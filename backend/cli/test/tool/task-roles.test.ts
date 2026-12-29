import { afterEach, expect, spyOn, test } from "bun:test"
import { Tool } from "../../src/tool/tool"
import { Config } from "../../src/config/config"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { Identifier } from "../../src/id/id"
import { TaskTool } from "../../src/tool/task"
import { SubagentBudget } from "../../src/session/subagent-budget"
import { RouteState } from "../../src/session/route-state"
import { WorkerRecord } from "../../src/session/worker-record"
import { WorkerSettings } from "../../src/config/worker-settings"
import { tmpdir, trustProject } from "../fixture/fixture"
import {
  stressProviderConfig,
  STRESS_PROVIDER_ID,
  STRESS_PROVIDER_MODEL,
  STRESS_PROVIDER_COMPACT_MODEL,
} from "../fixture/stress-provider"

const lead = { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL }
const entry = (modelID: string, providerID = STRESS_PROVIDER_ID) => ({ providerID, modelID, route: "local" as const })
type Lists = { deep?: ReturnType<typeof entry>[]; fast?: ReturnType<typeof entry>[] }
type Body = { model: string; messages: unknown[]; tools?: unknown[] }
type Handler = (body: Body, turn: number) => Response | undefined

const cooled: string[] = []
afterEach(async () => {
  for (const key of cooled.splice(0)) await RouteState.clear(key)
})

const chunk = (model: string, delta: Record<string, unknown>, finish: string | null, prompt = 50) =>
  `data: ${JSON.stringify({
    id: "task-roles",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: finish ? {} : delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: prompt, completion_tokens: 10, total_tokens: prompt + 10 } } : {}),
  })}\n\n`
const sse = (body: string) =>
  new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
const answer = (model: string, text = "Outcome: Complete\nFindings: fixture done.") =>
  sse(chunk(model, { role: "assistant", content: text }, null) + chunk(model, {}, "stop"))

async function fixture(
  input: {
    subagents: Record<string, unknown>
    handler?: Handler
    depth?: number
    /** Extra providers beside the stress one, e.g. one on another access route. */
    providers?: Record<string, unknown>
  },
  fn: (ctx: {
    parent: Session.Info
    directory: string
    requests: Body[]
    execute: (
      params?: Record<string, unknown>,
      extra?: Record<string, unknown>,
    ) => Promise<{
      title: string
      output: string
      metadata: Record<string, unknown>
    }>
  }) => Promise<void>,
) {
  const requests: Body[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Body
      if (!body.tools?.length) return answer(body.model, "Fixture title")
      requests.push(body)
      return input.handler?.(body, requests.length) ?? answer(body.model)
    },
  })
  const provider = stressProviderConfig(`http://127.0.0.1:${server.port}/v1`)
  const previous = await Config.getGlobalRaw()
  await Config.updateGlobal({ subagents: input.subagents }, { preserveInstances: true })
  try {
    await using tmp = await tmpdir({
      git: true,
      config: {
        ...provider,
        ...(input.providers
          ? {
              enabled_providers: [...provider.enabled_providers, ...Object.keys(input.providers)],
              provider: { ...provider.provider, ...input.providers },
            }
          : {}),
        ...(input.depth ? { subagent_depth: input.depth } : {}),
        harness: { review: false, budget: false, unattended: false, deliverables: false, acceptance: false },
        agent: {
          probe: {
            mode: "subagent",
            prompt: "Return a concise report.",
            permission: { "*": "deny", read: "allow", ...(input.depth ? { task: "allow" } : {}) },
          },
        },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await trustProject()
        const parent = await Session.create({ title: "Roles fixture" })
        const userID = Identifier.ascending("message")
        await Session.updateMessage({
          id: userID,
          sessionID: parent.id,
          role: "user",
          agent: "research",
          model: lead,
          effort: "normal",
          time: { created: Date.now() },
        })
        const execute = async (params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
          const messageID = Identifier.ascending("message")
          await Session.updateMessage({
            id: messageID,
            sessionID: parent.id,
            parentID: userID,
            role: "assistant",
            modelID: lead.modelID,
            providerID: lead.providerID,
            mode: "research",
            agent: "research",
            path: { cwd: tmp.path, root: tmp.path },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: Date.now() },
          })
          const tool = await TaskTool.init()
          return tool.execute(
            tool.parameters.parse({
              description: "Role probe",
              prompt: "Return your findings.",
              subagent_type: "probe",
              ...params,
            }) as never,
            {
              sessionID: parent.id,
              messageID,
              callID: `call_${crypto.randomUUID()}`,
              agent: "research",
              abort: new AbortController().signal,
              messages: [],
              ask: async () => {},
              metadata: async () => {},
              extra: { bypassAgentCheck: true, ...extra },
            },
          )
        }
        await fn({ parent, directory: tmp.path, requests, execute })
      },
    })
  } finally {
    await Config.replaceGlobal(previous.content)
    server.stop(true)
  }
}

async function surface(subagents: Record<string, unknown>) {
  let result: { description: string; schema: unknown } | undefined
  await fixture({ subagents }, async () => {
    const tool = await TaskTool.init()
    result = { description: tool.description, schema: Tool.schema(tool.parameters, "output") }
  })
  return result!
}

const BASE_KEYS = [
  "description",
  "prompt",
  "subagent_type",
  "task_id",
  "command",
  "expected_output",
  "allocation",
  "background",
]

test("with both lists empty the task tool schema and description are unchanged", async () => {
  const empty = await surface({ enabled: true, tokens: 200000 })
  expect(Object.keys((empty.schema as { properties: Record<string, unknown> }).properties)).toEqual(BASE_KEYS)
  expect(empty.description).toContain("Stopped workers keep model/route. Fresh runs")
  expect(empty.description).not.toContain("role")
  expect(empty.description).not.toContain("Leave allocation out")
  expect(empty.description).toMatchSnapshot()
  expect(empty.schema).toMatchSnapshot()

  const listed = await surface({ enabled: true, tokens: 200000, fast: [entry(STRESS_PROVIDER_COMPACT_MODEL)] })
  const properties = (listed.schema as { properties: Record<string, { enum?: string[]; maxLength?: number }> })
    .properties
  expect(Object.keys(properties)).toEqual([...BASE_KEYS, "role", "role_reason"])
  expect(properties.role.enum).toEqual(["deep", "fast"])
  expect(properties.role_reason.maxLength).toBe(200)
  expect(listed.description).toContain(
    "After a limit stop, continuing the worker resumes it on the next model in the person's list; other stopped workers keep model/route.",
  )
  expect(listed.description).toContain("Leave allocation out for a normal job; set it only to give a big job more.")
  expect(listed.description).not.toContain("Stopped workers keep model/route.")
})

test("description is byte-identical across two sessions with the same lists", async () => {
  const lists = { enabled: true, tokens: 200000, deep: [entry(STRESS_PROVIDER_MODEL)] }
  const first = await surface(lists)
  const second = await surface(lists)
  expect(second.description).toBe(first.description)
  expect(JSON.stringify(second.schema)).toBe(JSON.stringify(first.schema))
})

test("role fast with every Fast entry failing starts no child and returns the refusal", async () => {
  await fixture(
    {
      subagents: {
        enabled: true,
        tokens: 200000,
        deep: [entry(STRESS_PROVIDER_MODEL)],
        fast: [entry("glm-5.3", "ghost")],
      },
    },
    async ({ parent, execute, requests }) => {
      const error = await execute({ role: "fast", role_reason: "bulk reading" }).catch((x: unknown) => x)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toStartWith("No fast model available: glm-5.3 · Local (not connected).")
      expect((error as Error).message).toEndWith("start it as role deep if it needs a stronger model.")
      expect(requests).toHaveLength(0)
      expect(await Session.children(parent.id)).toHaveLength(0)
    },
  )
})

test("a role worker records its role, reason and stretch and reports them", async () => {
  await fixture(
    { subagents: { enabled: true, tokens: 200000, fast: [entry(STRESS_PROVIDER_COMPACT_MODEL)] } },
    async ({ execute, requests }) => {
      const result = await execute({ role: "fast", role_reason: "bulk reading" })
      expect(requests.at(-1)?.model).toBe(STRESS_PROVIDER_COMPACT_MODEL)
      const childID = result.metadata.sessionId as string
      const record = (await WorkerRecord.read(childID))!
      expect(record).toMatchObject({ role: "fast", listRole: "fast", reason: "bulk reading", resumes: 0 })
      expect(WorkerRecord.current(record).entry).toMatchObject(entry(STRESS_PROVIDER_COMPACT_MODEL))
      expect(result.output).toContain(`model=${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_COMPACT_MODEL}; route=local`)
      expect(result.output).toContain("role=fast")
      expect(result.metadata.worker).toMatchObject({ role: "fast", reason: "bulk reading", wallet: false })
    },
  )
})

test("a list worker without bounded runs reports a short runtime line", async () => {
  await fixture(
    { subagents: { enabled: false, deep: [entry(STRESS_PROVIDER_COMPACT_MODEL)] } },
    async ({ execute }) => {
      const result = await execute()
      expect(result.output).toContain(
        `Runtime: model=${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_COMPACT_MODEL} route=local role=deep`,
      )
      expect(result.output).not.toContain("Runtime accounting")
    },
  )
})

/** The first entry reads a file, then hits a 429 whose retry-after outlasts the worker's deadline. */
const limited =
  (prompt = 50): Handler =>
  (body, turn) => {
    if (body.model !== STRESS_PROVIDER_MODEL) return undefined
    if (turn === 1)
      return sse(
        chunk(
          body.model,
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_read_notes",
                type: "function",
                function: { name: "read", arguments: JSON.stringify({ filePath: "notes.txt" }) },
              },
            ],
          },
          null,
        ) + chunk(body.model, {}, "tool_calls", prompt),
      )
    return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "86400" },
    })
  }

test("resume after a limit stop continues the same session on the next entry with earlier tool results", async () => {
  cooled.push(RouteState.modelKey(STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL))
  await fixture(
    {
      subagents: {
        enabled: true,
        tokens: 200000,
        deep: [entry(STRESS_PROVIDER_MODEL), entry(STRESS_PROVIDER_COMPACT_MODEL)],
      },
      handler: limited(),
    },
    async ({ execute, requests }) => {
      const first = await execute()
      const childID = first.metadata.sessionId as string
      expect(first.metadata.stopReason).toBe("route_limit")
      expect(first.output).toContain("Worker stopped: rate limited until")
      expect(first.output).toContain(
        "Continue this task_id to resume on the next model in the person's list, or finish the work yourself.",
      )

      const resumed = await execute({ task_id: childID, prompt: "Continue from where you stopped." })
      expect(resumed.metadata.sessionId).toBe(childID)
      expect(resumed.metadata.outcome).toBe("completed")
      const last = requests.at(-1)!
      expect(last.model).toBe(STRESS_PROVIDER_COMPACT_MODEL)
      // The completed read and its result stay in the history the new model receives.
      expect(last.messages).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: "call_read_notes" }))
      const record = (await WorkerRecord.read(childID))!
      expect(record.resumes).toBe(1)
      expect(record.stretches.map((s) => s.entry.modelID)).toEqual([
        STRESS_PROVIDER_MODEL,
        STRESS_PROVIDER_COMPACT_MODEL,
      ])
      expect(record.stretches[0]!.stopReason).toBe("route_limit")
      expect(resumed.output).toContain(`model=${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_COMPACT_MODEL}; route=local`)
      expect(resumed.output).toContain("Resumed on")
      expect((await SubagentBudget.read(childID))?.worker.model.modelID).toBe(STRESS_PROVIDER_COMPACT_MODEL)
      expect((resumed.metadata.worker as { stretches: unknown[] }).stretches).toHaveLength(2)
    },
  )
}, 60_000)

test("a resume whose allowance is refused leaves the record on the stopped entry", async () => {
  cooled.push(RouteState.modelKey(STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL))
  await fixture(
    {
      subagents: {
        enabled: true,
        tokens: 200000,
        deep: [entry(STRESS_PROVIDER_MODEL), entry(STRESS_PROVIDER_COMPACT_MODEL)],
      },
      handler: limited(),
    },
    async ({ execute, requests }) => {
      const first = await execute()
      const childID = first.metadata.sessionId as string
      // Admission said yes, then the pool changed before the allowance opened: the lost race.
      const open = spyOn(SubagentBudget, "open").mockImplementationOnce(async () => {
        throw new SubagentBudget.LimitError("budget_limit", "Subagent allowance limit reached")
      })
      const refused = await execute({ task_id: childID, prompt: "Continue from where you stopped." }).catch(
        (error: unknown) => error,
      )
      open.mockRestore()
      expect(refused).toBeDefined()
      const kept = (await WorkerRecord.read(childID))!
      expect(kept.resumes).toBe(0)
      expect(kept.stretches.map((s) => s.entry.modelID)).toEqual([STRESS_PROVIDER_MODEL])
      expect(WorkerRecord.current(kept).stopReason).toBe("route_limit")

      const resumed = await execute({ task_id: childID, prompt: "Continue from where you stopped." })
      expect(resumed.metadata.outcome).toBe("completed")
      expect(requests.at(-1)!.model).toBe(STRESS_PROVIDER_COMPACT_MODEL)
      const record = (await WorkerRecord.read(childID))!
      expect(record.resumes).toBe(1)
      expect(record.stretches.map((s) => s.entry.modelID)).toEqual([
        STRESS_PROVIDER_MODEL,
        STRESS_PROVIDER_COMPACT_MODEL,
      ])
    },
  )
}, 60_000)

test("continuation on a removed entry is refused", async () => {
  await fixture(
    { subagents: { enabled: true, tokens: 200000, deep: [entry(STRESS_PROVIDER_MODEL)] } },
    async ({ execute, requests }) => {
      const first = await execute()
      expect(first.metadata.outcome).toBe("completed")
      const count = requests.length
      await Config.updateGlobal(
        { subagents: { enabled: true, tokens: 200000, deep: [entry(STRESS_PROVIDER_COMPACT_MODEL)] } },
        { preserveInstances: true },
      )
      const error = await execute({ task_id: first.metadata.sessionId }).catch((x: unknown) => x)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toStartWith(
        "This worker's model is no longer in your worker lists or not available (",
      )
      expect((error as Error).message).toEndWith("). Finish the work yourself or start a new worker.")
      expect(requests).toHaveLength(count)
    },
  )
})

test("--worker-model still wins over the lists", async () => {
  await fixture(
    { subagents: { enabled: true, tokens: 200000, deep: [entry(STRESS_PROVIDER_COMPACT_MODEL)] } },
    async ({ execute, requests }) => {
      const result = await execute(
        {},
        {
          delegationSettings: {
            workerModel: lead,
            workerModelOverride: true,
          } satisfies Partial<MessageV2.DelegationSettings>,
        },
      )
      expect(requests.at(-1)?.model).toBe(STRESS_PROVIDER_MODEL)
      expect(await WorkerRecord.read(result.metadata.sessionId as string)).toBeUndefined()
    },
  )
})

test("a worker started by a worker uses the same lists and the root conversation's pool", async () => {
  await fixture(
    {
      depth: 2,
      subagents: { enabled: true, tokens: 200000, walletCap: 3, deep: [entry(STRESS_PROVIDER_COMPACT_MODEL)] },
      handler: (body) => {
        const text = JSON.stringify(body.messages)
        if (!text.includes("NESTED_OUTER") || text.includes("NESTED_INNER") || text.includes('"role":"tool"'))
          return undefined
        return sse(
          chunk(
            body.model,
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_nested",
                  type: "function",
                  function: {
                    name: "task",
                    arguments: JSON.stringify({
                      description: "Inner",
                      prompt: "NESTED_INNER: return findings.",
                      subagent_type: "probe",
                    }),
                  },
                },
              ],
            },
            null,
          ) + chunk(body.model, {}, "tool_calls"),
        )
      },
    },
    async ({ parent, execute, requests }) => {
      const outer = await execute({ prompt: "NESTED_OUTER: delegate one check." })
      const outerID = outer.metadata.sessionId as string
      const [inner] = await Session.children(outerID)
      expect(inner).toBeDefined()
      const record = (await WorkerRecord.read(inner!.id))!
      expect(record.rootSessionID).toBe(parent.id)
      expect(WorkerRecord.current(record).entry.modelID).toBe(STRESS_PROVIDER_COMPACT_MODEL)
      expect(requests.filter((r) => JSON.stringify(r.messages).includes("NESTED_INNER")).length).toBeGreaterThan(0)
      const pool = (await SubagentBudget.snapshot(parent.id))!
      expect(Object.keys(pool.workers).sort()).toEqual([outerID, inner!.id].sort())
    },
  )
}, 60_000)

test("a Wallet entry is refused once the root conversation's Wallet cap is used", async () => {
  await fixture({ subagents: { enabled: false } }, async ({ parent }) => {
    const base = {
      rootSessionID: parent.id,
      parentSessionID: parent.id,
      assignmentID: "a",
      objective: "o",
      expectedOutput: "e",
      model: lead,
      route: SubagentBudget.WALLET,
      unit: "usd" as const,
      settings: { enabled: false, walletCap: 1 },
      walletCap: 1,
    }
    expect(await SubagentBudget.admits({ ...base, sessionID: "ses_a", capOnly: true })).toEqual({ ok: true })
    await SubagentBudget.initialize(parent.id, base.settings, { capOnly: true })
    const worker = await SubagentBudget.open({ ...base, sessionID: "ses_a", allocation: SubagentBudget.dollars(1) })
    expect(worker.active).toBe(true)
    expect(await SubagentBudget.admits({ ...base, sessionID: "ses_b", assignmentID: "b", capOnly: true })).toEqual({
      ok: false,
      reason: "Wallet cap reached for this conversation",
    })
    expect((await SubagentBudget.inspect(parent.id))?.workers["ses_b"]).toBeUndefined()
  })
})

test("a resume whose history exceeds the next entry's window still selects it and compacts", async () => {
  cooled.push(RouteState.modelKey(STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL))
  await fixture(
    {
      subagents: {
        enabled: true,
        tokens: 2_000_000,
        deep: [entry(STRESS_PROVIDER_MODEL), entry(STRESS_PROVIDER_COMPACT_MODEL)],
      },
      // 60K of history is past 80% of the compact model's 64K window.
      handler: limited(60_000),
    },
    async ({ execute, requests }) => {
      const first = await execute()
      const childID = first.metadata.sessionId as string
      expect(first.metadata.stopReason).toBe("route_limit")
      const resumed = await execute({ task_id: childID, prompt: "Continue from where you stopped." })
      expect(resumed.metadata.outcome).toBe("completed")
      expect(WorkerRecord.current((await WorkerRecord.read(childID))!).entry.modelID).toBe(
        STRESS_PROVIDER_COMPACT_MODEL,
      )
      expect(requests.at(-1)?.model).toBe(STRESS_PROVIDER_COMPACT_MODEL)
      const parts = (await Session.messages({ sessionID: childID })).flatMap((message) => message.parts)
      expect(parts.some((part) => part.type === "compaction")).toBe(true)
    },
  )
}, 60_000)

const remote = {
  wk: {
    name: "Remote fixture",
    npm: "@ai-sdk/openai-compatible",
    env: [],
    options: { apiKey: "wk-fixture-only", baseURL: "https://example.invalid/v1" },
    models: { kimi: { name: "Kimi", tool_call: true, limit: { context: 200_000, output: 4_096 } } },
  },
}

test("a worker started before the lists keeps its route when a continuation selects", async () => {
  await fixture({ subagents: { enabled: true, tokens: 200000 }, providers: remote }, async ({ execute, requests }) => {
    const first = await execute()
    const childID = first.metadata.sessionId as string
    const count = requests.length
    await Config.updateGlobal(
      { subagents: { enabled: true, tokens: 200000, deep: [{ providerID: "wk", modelID: "kimi", route: "byok" }] } },
      { preserveInstances: true },
    )
    const error = await execute({ task_id: childID }).catch((x: unknown) => x)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toStartWith(
      "No deep model available: Kimi · Your key (different route than this worker).",
    )
    expect(requests).toHaveLength(count)
    await Config.updateGlobal(
      {
        subagents: {
          enabled: true,
          tokens: 200000,
          deep: [{ providerID: "wk", modelID: "kimi", route: "byok" }, entry(STRESS_PROVIDER_COMPACT_MODEL)],
        },
      },
      { preserveInstances: true },
    )
    const resumed = await execute({ task_id: childID })
    expect(resumed.metadata.outcome).toBe("completed")
    expect(requests.at(-1)?.model).toBe(STRESS_PROVIDER_COMPACT_MODEL)
    expect(resumed.output).toContain("skipped: Kimi · Your key (different route than this worker)")
  })
})

test("a recorded worker's continuation keeps its entry over --worker-model", async () => {
  await fixture(
    { subagents: { enabled: true, tokens: 200000, deep: [entry(STRESS_PROVIDER_COMPACT_MODEL)] } },
    async ({ execute, requests }) => {
      const first = await execute()
      const childID = first.metadata.sessionId as string
      const resumed = await execute(
        { task_id: childID },
        { delegationSettings: { workerModel: lead, workerModelOverride: true } },
      )
      expect(resumed.metadata.outcome).toBe("completed")
      expect(requests.at(-1)?.model).toBe(STRESS_PROVIDER_COMPACT_MODEL)
      expect(resumed.metadata.model).toEqual({ providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_COMPACT_MODEL })
      expect(resumed.output).toContain(`model=${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_COMPACT_MODEL}`)
    },
  )
})

test("the task tool sees lists saved to worker.json at once, as the registry does", async () => {
  await fixture({ subagents: { enabled: true, tokens: 200000 } }, async () => {
    // Warm the cached global config, then change worker.json behind it.
    await Config.getGlobal()
    const empty = (await TaskTool.init()).description
    expect(empty).not.toContain("role")
    await WorkerSettings.write({
      version: 1,
      enabled: true,
      tokens: 200000,
      deep: [entry(STRESS_PROVIDER_MODEL)],
      fast: [],
    } as never)
    const listed = (await TaskTool.init()).description
    expect(listed).toContain("Leave allocation out for a normal job")
    // Byte-stable while the lists stay non-empty, whatever they hold.
    await WorkerSettings.write({
      version: 1,
      enabled: true,
      tokens: 200000,
      deep: [entry(STRESS_PROVIDER_COMPACT_MODEL)],
      fast: [entry(STRESS_PROVIDER_MODEL)],
    } as never)
    expect((await TaskTool.init()).description).toBe(listed)
    await WorkerSettings.write({ version: 1, enabled: true, tokens: 200000, deep: [], fast: [] } as never)
    expect((await TaskTool.init()).description).toBe(empty)
  })
})
