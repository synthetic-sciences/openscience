import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Experiments } from "../../src/experiments"
import { StudyLedger } from "../../src/experiments/ledger"
import { TrackingSDK } from "../../src/experiments/sdk"
import { RunPaths } from "../../src/sandbox/run-paths"
import { tmpdir } from "../fixture/fixture"

const projectID = `prj_test_${Math.random().toString(36).slice(2, 10)}`

afterEach(() => {
  RunPaths.reset()
  Experiments.close()
})

async function study(root: string) {
  const created = await Experiments.createStudy({
    projectID,
    sessionID: "ses_test",
    name: "line fit",
    purpose: "fit y = 3x + 2",
    metric: "val_mse",
    direction: "minimize",
    root,
    concurrency: 1,
    budget: { maxRuns: 2 },
  })
  return created.id
}

describe("study files with the paths of one run", () => {
  for (const [rule, message] of [
    ["read", "is read-only in this run"],
    ["hide", "is hidden in this run"],
  ] as const) {
    test(`are not written through a symlink to a --sandbox-${rule} file`, async () => {
      await using tmp = await tmpdir()
      const target = path.join(tmp.path, "grader", "config.yaml")
      const root = path.join(tmp.path, "study")
      await Bun.write(target, "a: 1\n")
      await fs.mkdir(root)
      await fs.symlink(target, path.join(root, "lessons.md"))
      RunPaths.set({ [rule]: ["grader"] }, tmp.path)

      await expect(StudyLedger.render(await study(root), { projectID })).rejects.toThrow(message)
      expect(await Bun.file(target).text()).toBe("a: 1\n")
      // The other three are not written either: the study is rendered whole or not at all.
      expect(await fs.readdir(root)).toEqual(["lessons.md"])
    })
  }

  test("are not written through a dangling symlink, whose target would be made", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "data"))
    await fs.symlink(path.join(tmp.path, "data", "new.md"), path.join(tmp.path, "lessons.md"))
    RunPaths.set({ read: ["data"] }, tmp.path)
    await expect(StudyLedger.render(await study(tmp.path), { projectID })).rejects.toThrow("broken symbolic link")
    expect(await fs.readdir(path.join(tmp.path, "data"))).toEqual([])
  })

  test("are written as before where the run allows it", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "data"))
    RunPaths.set({ read: ["data"] }, tmp.path)
    await StudyLedger.render(await study(path.join(tmp.path, "study")), { projectID })
    expect((await fs.readdir(path.join(tmp.path, "study"))).toSorted()).toEqual([...StudyLedger.FILES].toSorted())
  })
})

test("the tracking SDK is not written into a read-only folder", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "study")
  await fs.mkdir(path.join(tmp.path, "data"))
  await fs.mkdir(path.join(root, ".openscience"), { recursive: true })
  await fs.symlink(path.join(tmp.path, "data"), path.join(root, ".openscience", "sdk"))
  RunPaths.set({ read: ["data"] }, tmp.path)
  await expect(TrackingSDK.materialize(root, { shim: true })).rejects.toThrow("is read-only in this run")
  expect(await fs.readdir(path.join(tmp.path, "data"))).toEqual([])
})
