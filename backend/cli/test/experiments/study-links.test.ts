import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Experiments } from "../../src/experiments"
import { StudyLedger } from "../../src/experiments/ledger"
import { TrackingSDK } from "../../src/experiments/sdk"
import { SafeFileIO } from "../../src/file/safe-io"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { StudyTool } from "../../src/tool/study"
import type { Tool } from "../../src/tool/tool"
import { tmpdir, trustProject } from "../fixture/fixture"

afterEach(() => Experiments.close())

const link = process.platform === "win32" ? test.skip : test

/** `run` gets a project folder and a folder outside it that holds `keep.txt`. */
async function project(
  run: (
    create: (root?: string) => Promise<unknown>,
    dir: string,
    out: string,
    start: () => Promise<unknown>,
  ) => Promise<void>,
) {
  await using tmp = await tmpdir()
  const dir = path.join(tmp.path, "project")
  const out = path.join(tmp.path, "outside")
  await fs.mkdir(dir)
  await fs.mkdir(out)
  await fs.writeFile(path.join(out, "keep.txt"), "mine")
  await Instance.provide({
    directory: dir,
    fn: async () => {
      await trustProject()
      const session = await Session.create({})
      const ctx = {
        sessionID: session.id,
        messageID: "msg_test",
        agent: "research",
        abort: new AbortController().signal,
        extra: {},
        messages: [],
        metadata: () => undefined,
        ask: async () => {},
      } as unknown as Tool.Context
      const study = await StudyTool.init()
      const create = (root?: string) =>
        study.execute(
          {
            action: "create",
            name: "s",
            purpose: "p",
            metric: "loss",
            direction: "minimize",
            budget: { maxRuns: 1 },
            root,
          },
          ctx,
        )
      await run(create, dir, out, () => study.execute({ action: "start", command: "true" }, ctx))
    },
  })
  expect(await fs.readdir(out)).toEqual(["keep.txt"])
  expect(await fs.readFile(path.join(out, "keep.txt"), "utf8")).toBe("mine")
}

link("a study folder that is a link to another place is refused", async () => {
  await project(async (create, dir, out) => {
    await fs.symlink(out, path.join(dir, "study"))
    await expect(create("study")).rejects.toThrow("root must stay inside the working folder")
    await expect(create("study/deeper")).rejects.toThrow("root must stay inside the working folder")
  })
})

link("the ledger is not written through a planted link", async () => {
  await project(async (create, dir, out, start) => {
    await create("study")
    const study = (await Experiments.listStudies())[0]!
    for (const target of ["keep.txt", "new.txt"]) {
      await fs.rm(path.join(dir, "study", "ideas.md"), { force: true })
      await fs.symlink(path.join(out, target), path.join(dir, "study", "ideas.md"))
      await expect(StudyLedger.render(study.id)).rejects.toThrow()
    }
    // Later, the whole folder is swapped for a link.
    await fs.rename(path.join(dir, "study"), path.join(dir, "old"))
    await fs.symlink(out, path.join(dir, "study"))
    await expect(StudyLedger.render(study.id)).rejects.toThrow()
    await expect(start()).rejects.toThrow("cwd must stay inside the study root")
  })
})

link("the tracking SDK is not written through a planted link", async () => {
  await project(async (_create, dir, out) => {
    await fs.mkdir(path.dirname(path.join(dir, TrackingSDK.DIRECTORY)), { recursive: true })
    await fs.symlink(out, path.join(dir, TrackingSDK.DIRECTORY))
    await expect(TrackingSDK.materialize(dir, { shim: true })).rejects.toThrow()
  })
})

test("two renders at the same time both succeed", async () => {
  await project(async (create, dir) => {
    await create()
    const study = (await Experiments.listStudies())[0]!
    await fs.writeFile(path.join(dir, "study.md"), "edited")
    await Promise.all(Array.from({ length: 4 }, () => StudyLedger.render(study.id)))
    const file = path.join(dir, "both.txt")
    await Promise.all(Array.from({ length: 40 }, (_, index) => SafeFileIO.put(file, `writer ${index}`)))
    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([])
    expect(await fs.readFile(path.join(dir, "study.md"), "utf8")).toStartWith("# s")
  })
})

link("two processes can write the same file at the same time", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "both.txt")
  const code = `
    const { SafeFileIO } = await import(${JSON.stringify(path.join(import.meta.dir, "../../src/file/safe-io.ts"))})
    for (let i = 0; i < 60; i++) {
      await SafeFileIO.put(${JSON.stringify(file)}, process.pid + " " + i)
      await Bun.sleep(Math.random() * 10)
    }
    process.exit(0)`
  const writers = [1, 2].map(() =>
    Bun.spawn([process.execPath, "-e", code], {
      env: process.env,
      cwd: path.join(import.meta.dir, "../.."),
      stderr: "pipe",
    }),
  )
  const errors = await Promise.all(writers.map((writer) => new Response(writer.stderr).text()))
  expect(await Promise.all(writers.map((writer) => writer.exited))).toEqual([0, 0])
  expect(errors.join("")).not.toContain("Error")
})
