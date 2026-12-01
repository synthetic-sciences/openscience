import { expect, test } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Experiments } from "../../src/experiments"
import { StudyDriver } from "../../src/experiments/driver"
import { StudyReplay } from "../../src/experiments/replay"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { StudyTool } from "../../src/tool/study"
import type { Tool } from "../../src/tool/tool"
import { tmpdir, trustProject } from "../fixture/fixture"

test("replays a verified study in another worktree and retains both outcomes", async () => {
  await using tmp = await tmpdir()
  const first = path.join(tmp.path, "original")
  const second = path.join(tmp.path, "replay")
  await fs.mkdir(first)
  const git = async (...args: string[]) => {
    const result = await Bun.$`git -C ${first} ${args}`.quiet().nothrow()
    if (result.exitCode) throw new Error(result.stderr.toString())
  }
  await git("init", "-q")
  await Bun.write(path.join(first, "data.txt"), "7\n")
  await Bun.write(
    path.join(first, "job.sh"),
    `set -e
read value <data.txt
echo "$value" > output.txt
printf '@@openscience.track {"t":"summary","s":{"score":%s}}\\n' "$value"
`,
  )
  await git("add", "job.sh", "data.txt")
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "inputs")
  await git("worktree", "add", "--detach", second, "HEAD")
  await Instance.provide({
    directory: first,
    fn: async () => {
      await trustProject()
      StudyDriver.configure({ idle: () => false, prompt: async () => undefined })
      const setup = async (root: string) => {
        const session = await Session.create({ workspace: "project" })
        const study = await Experiments.createStudy({
          sessionID: session.id,
          name: "replay fixture",
          purpose: "measure",
          metric: "score",
          direction: "maximize",
          root,
          concurrency: 1,
          killCriteria: "",
          budget: { maxRuns: 2 },
        })
        const [idea] = await Experiments.proposeIdeas(study.id, [
          { title: "measure", description: "read the pinned dataset", why: "check", ev: 0, config: { seed: 4 } },
        ])
        const ctx: Tool.Context = {
          sessionID: session.id,
          messageID: "msg_test",
          agent: "research",
          abort: new AbortController().signal,
          messages: [],
          ask: async () => {},
          metadata: () => {},
        }
        return { study, idea: idea!, ctx }
      }
      const tool = await StudyTool.init()
      const command = "sh job.sh"
      const original = await setup(first)
      const execute = async (input: Parameters<typeof tool.execute>[0], task: Awaited<ReturnType<typeof setup>>) => {
        const result = await tool.execute({ ...input, idea_id: task.idea.id, command }, task.ctx)
        const runID = result.metadata.run?.id
        if (!runID) throw new Error(result.output)
        for (let i = 0; i < 100; i++) {
          await StudyDriver.tick(task.study.id)
          const run = await Experiments.getRun(runID)
          if (run?.status === "finished") return (await Experiments.manifest(runID))!
          if (run && run.status !== "running") throw new Error(JSON.stringify(run))
          await Bun.sleep(100)
        }
        throw new Error("Local replay fixture timed out")
      }
      const manifest = await execute(
        {
          action: "start",
          replay_inputs: [
            { role: "code", path: "job.sh" },
            { role: "data", path: "data.txt" },
          ],
          artifacts: ["output.txt"],
        },
        original,
      )
      expect(manifest.outcome.metrics.score).toBe(7)
      expect(manifest.recipe.inputs).toHaveLength(2)
      expect(manifest.recipe.git?.commit).toHaveLength(40)
      expect(manifest.recipe.git?.changedFiles).toEqual([])
      expect(manifest.recipe.config.seed).toBe(4)
      expect(manifest.outcome.outputs).toHaveLength(1)
      await Instance.provide({
        directory: second,
        fn: async () => {
          await trustProject()
          StudyDriver.configure({ idle: () => false, prompt: async () => undefined })
          const next = await setup(second)
          const manifest_path = "original.study-replay.json"
          await Bun.write(path.join(second, manifest_path), JSON.stringify(manifest))
          const check = () =>
            tool.execute({ action: "preflight", manifest_path }, next.ctx).then((x) => JSON.parse(x.output))
          expect((await check()).ready).toBe(true)
          await Bun.write(path.join(second, "data.txt"), "8\n")
          expect((await check()).issues).toContain("data.txt: content differs from the original run.")
          await expect(
            tool.execute({ action: "replay", idea_id: next.idea.id, manifest_path, command }, next.ctx),
          ).rejects.toThrow("data.txt")
          expect(await Experiments.listRuns({ studyID: next.study.id })).toHaveLength(0)
          await fs.unlink(path.join(second, "data.txt"))
          expect((await check()).issues.some((x: string) => x.includes("data.txt"))).toBe(true)
          await Bun.write(path.join(second, "data.txt"), "7\n")
          const replay = await execute({ action: "replay", manifest_path }, next)
          expect(replay.runID).not.toBe(manifest.runID)
          expect(replay.replayOf).toBe(manifest.runID)
          expect(replay.comparison?.metrics).toContainEqual({ key: "score", original: 7, replay: 7, delta: 0 })
          expect(replay.comparison?.outputs[0]?.match).toBe(true)
        },
      })
      expect(StudyReplay.Manifest.parse(await Experiments.manifest(manifest.runID))).toEqual(
        StudyReplay.Manifest.parse(manifest),
      )
    },
  })
}, 30_000)
