import { expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"

test("a project that was first opened without its start steps runs them once for the next request that has them", async () => {
  await using tmp = await tmpdir()
  let starts = 0
  const init = async () => {
    await Bun.sleep(20)
    starts++
  }
  await Instance.provide({ directory: tmp.path, fn: () => undefined })
  const seen = await Promise.all([1, 2].map(() => Instance.provide({ directory: tmp.path, init, fn: () => starts })))
  expect(seen).toEqual([1, 1])
  await Instance.provide({ directory: tmp.path, init, fn: () => Instance.dispose() })
  expect(starts).toBe(1)
})

test("start steps that fail on an open project release it, and the next request starts it again", async () => {
  await using tmp = await tmpdir()
  let released = 0
  const runtime = Instance.state(
    () => ({}),
    async () => {
      released++
    },
  )
  await Instance.provide({ directory: tmp.path, fn: () => undefined })
  const failing = async () => {
    runtime()
    throw new Error("start failed")
  }
  await expect(Instance.provide({ directory: tmp.path, init: failing, fn: () => "served" })).rejects.toThrow(
    "start failed",
  )
  expect(released).toBe(1)
  expect(Instance.has(tmp.path)).toBe(false)

  let started = false
  const init = async () => {
    started = true
  }
  await Instance.provide({ directory: tmp.path, init, fn: () => Instance.dispose() })
  expect(started).toBe(true)
})
