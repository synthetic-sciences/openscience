import { afterEach, expect, test } from "bun:test"
import path from "node:path"
import { Experiments } from "../../src/experiments"
import { StudyDriver } from "../../src/experiments/driver"
import { Instance } from "../../src/project/instance"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionWake } from "../../src/session/wake"
import { tmpdir, trustProject } from "../fixture/fixture"

const boundary = StudyDriver.boundary.processStart

afterEach(() => {
  RunPaths.reset()
  Session.releaseRunPaths()
  StudyDriver.boundary.processStart = boundary
  Experiments.close()
})

/** A session that another run started with a hide rule. */
async function marked(hidden: string) {
  RunPaths.set({ hide: [hidden] })
  const session = await Session.create({ workspace: "project" })
  RunPaths.reset()
  // As another process sees it.
  Session.releaseRunPaths()
  return session
}

const model = { providerID: "none", modelID: "none" }

for (const flags of [false, true]) {
  const where = flags ? "a run with other flags" : "a process without flags"

  test(`${where} cannot start a turn or a command in a marked session`, async () => {
    await using tmp = await tmpdir({ git: true })
    await using extra = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const session = await marked(extra.path)
        if (flags) RunPaths.set({ read: [extra.path] })
        const sessionID = session.id
        const parts = [{ type: "text" as const, text: "x" }]
        const attempts = {
          submit: () => SessionPrompt.submit({ sessionID, noReply: true, parts }),
          prompt: () => SessionPrompt.prompt({ sessionID, noReply: true, parts }),
          loop: () => SessionPrompt.loop(sessionID),
          shell: () => SessionPrompt.shell({ sessionID, agent: "research", model, command: "touch ran" }),
          command: () => SessionPrompt.command({ sessionID, command: "compact", arguments: "", model: "none/none" }),
        }
        for (const [name, attempt] of Object.entries(attempts)) {
          const error = await attempt().then(
            () => undefined,
            (error) => error,
          )
          expect([name, error?.name]).toEqual([name, "SessionRunPathsRequiredError"])
          SessionPrompt.assertNotBusy(sessionID)
        }
        // A detached result has no caller to answer to: it is dropped, not thrown.
        await SessionWake.deliver({ sessionID, agent: "research", model, text: "done", describe: "a job" })

        // A fork carries the same conversation, so it is no way around.
        const fork = await Session.fork({ sessionID })
        await expect(SessionPrompt.loop(fork.id)).rejects.toThrow("--sandbox-hide")

        expect(await Session.messages({ sessionID })).toEqual([])
        expect(await Bun.file(path.join(tmp.path, "ran")).exists()).toBe(false)
        await Session.update(sessionID, (draft) => void (draft.title = "renamed"))
        expect((await Session.get(sessionID)).title).toBe("renamed")
        await Session.remove(sessionID)
      },
    })
  })

  test(`${where} leaves a marked session's study, and its news, to the run that continues it`, async () => {
    await using tmp = await tmpdir({ git: true })
    await using extra = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const session = await marked(extra.path)
        if (flags) RunPaths.set({ read: [extra.path] })
        const study = await Experiments.createStudy({
          sessionID: session.id,
          name: "left",
          purpose: "p",
          metric: "loss",
          direction: "minimize",
          root: path.join(tmp.path, "study"),
          concurrency: 1,
          killCriteria: "",
          budget: {},
        })
        // A run whose dispatch died with its process: news that wakes the session.
        const run = await Experiments.createRun({
          name: "first",
          source: "job",
          studyID: study.id,
          sessionID: session.id,
        })
        StudyDriver.boundary.processStart = Date.now() + 60_000

        await StudyDriver.resumeAll()
        StudyDriver.stop()
        await StudyDriver.tick(study.id)
        await StudyDriver.tick(study.id)
        // A directive that could not reach the session is refused, not swallowed.
        await expect(StudyDriver.directive(study.id, "prefer small models")).rejects.toThrow("--sandbox-hide")

        expect(await Session.messages({ sessionID: session.id })).toEqual([])
        expect(await Experiments.getStudy(study.id)).toMatchObject({ status: "running", turns: 0, directives: [] })
        expect((await Experiments.getRun(run.id))?.status).toBe("running")
        // The study files are written by this process, outside the rules.
        expect(await Bun.file(path.join(tmp.path, "study", "study.md")).exists()).toBe(false)

        // The run that continues the session gets the news.
        const prompts: string[] = []
        StudyDriver.configure({ idle: () => true, prompt: async ({ text }) => void prompts.push(text) })
        if (!flags) RunPaths.set({ hide: [extra.path] })
        await Session.claimRunPaths(session.id)
        await StudyDriver.tick(study.id)
        expect((await Experiments.getRun(run.id))?.status).toBe("failed")
        expect(prompts).toHaveLength(1)
        expect(prompts[0]).toContain("the dispatch was interrupted")
      },
    })
  })
}

test("a run with sandbox paths does not wake another session's study with its folders", async () => {
  await using tmp = await tmpdir({ git: true })
  await using extra = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    init: trustProject,
    fn: async () => {
      const other = await Session.create({ workspace: "project" })
      const study = await Experiments.createStudy({
        sessionID: other.id,
        name: "other",
        purpose: "p",
        metric: "loss",
        direction: "minimize",
        root: path.join(tmp.path, "study"),
        concurrency: 1,
        killCriteria: "",
        budget: {},
      })
      const run = await Experiments.createRun({
        name: "first",
        source: "job",
        studyID: study.id,
        sessionID: other.id,
      })
      StudyDriver.boundary.processStart = Date.now() + 60_000
      const prompts: string[] = []
      StudyDriver.configure({ idle: () => true, prompt: async ({ text }) => void prompts.push(text) })

      RunPaths.set({ "read-write": [extra.path] })
      await StudyDriver.tick(study.id)
      expect(prompts).toEqual([])
      expect((await Experiments.getRun(run.id))?.status).toBe("running")
      await expect(SessionPrompt.loop(other.id)).rejects.toThrow("not part of this run")
      expect((await Session.get(other.id)).runPaths).toBeUndefined()

      RunPaths.reset()
      await StudyDriver.tick(study.id)
      expect(prompts).toHaveLength(1)
    },
  })
})
