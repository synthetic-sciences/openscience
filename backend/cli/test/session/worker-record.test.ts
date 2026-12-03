import { expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { WorkerRecord } from "../../src/session/worker-record"
import { tmpdir } from "../fixture/fixture"

const codex = { providerID: "openai", modelID: "gpt-6", route: "chatgpt" as const }
const opus = { providerID: "anthropic", modelID: "claude-opus-5-5", route: "byok" as const }
const kimi = { providerID: "synsci", modelID: "kimi-k3", route: "managed" as const }

async function within(fn: () => Promise<void>) {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({ directory: tmp.path, fn })
}

const started = () =>
  WorkerRecord.start({
    sessionID: "child",
    rootSessionID: "root",
    role: "deep",
    listRole: "deep",
    reason: "needs a careful read",
    skipped: [{ entry: opus, reason: "not connected" }],
    stretch: { entry: codex, startedAt: 1, reason: "first in list", unit: "tokens", grant: 100_000 },
  })

test("a started worker has one stretch and no resumes", async () => {
  await within(async () => {
    expect(await WorkerRecord.read("child")).toBeUndefined()
    const info = await started()
    expect(info.resumes).toBe(0)
    expect(info.stretches).toHaveLength(1)
    expect(WorkerRecord.current(info).entry).toEqual(codex)
    expect(await WorkerRecord.read("child")).toEqual(info)
  })
})

test("a resume adds a stretch and counts it", async () => {
  await within(async () => {
    await started()
    const info = await WorkerRecord.resume("child", {
      entry: opus,
      startedAt: 2,
      reason: "ChatGPT weekly limit",
      unit: "usd",
      grant: 900_000_000,
    })
    expect(info.resumes).toBe(1)
    expect(info.stretches.map((s) => s.entry)).toEqual([codex, opus])
    expect(WorkerRecord.current(info).entry).toEqual(opus)
    expect((await WorkerRecord.read("child"))!.resumes).toBe(1)
  })
})

test("a third resume is refused", async () => {
  await within(async () => {
    await started()
    await WorkerRecord.resume("child", { entry: opus, startedAt: 2, reason: "limit" })
    await WorkerRecord.resume("child", { entry: kimi, startedAt: 3, reason: "limit" })
    await expect(WorkerRecord.resume("child", { entry: codex, startedAt: 4, reason: "limit" })).rejects.toThrow(
      /resume/i,
    )
    const info = (await WorkerRecord.read("child"))!
    expect(info.resumes).toBe(2)
    expect(info.stretches).toHaveLength(3)
  })
})

test("resuming a worker with no record is refused", async () => {
  await within(async () => {
    await expect(WorkerRecord.resume("missing", { entry: opus, startedAt: 2, reason: "limit" })).rejects.toThrow()
  })
})
