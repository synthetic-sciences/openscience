import { describe, expect, test } from "bun:test"
import { Instance } from "../../../src/project/instance"
import { ExecutionHistory } from "../../../src/science/execution/history"
import { KernelRuntime, type KernelIdentity } from "../../../src/science/kernel/registry"
import "../../../src/tool/notebook"
import { executionSession, tmpdir } from "../../fixture/fixture"

const python = Bun.which("python3") ?? Bun.which("python")
const hasNumpy = python ? Bun.spawnSync([python, "-c", "import numpy"]).exitCode === 0 : false

const withKernel = async (
  fn: (identity: KernelIdentity, history: () => ReturnType<typeof ExecutionHistory.list>) => Promise<void>,
) => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const identity: KernelIdentity = {
        projectID: Instance.project.id,
        sessionID: session.id,
        name: "python",
        language: "python",
      }
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      try {
        await fn(identity, () => ExecutionHistory.list(scope, session.id))
      } finally {
        await KernelRuntime.release(identity)
      }
    },
  })
}

const person = { timeout: 30_000, origin: { actor: "person" as const } }
const agent = { timeout: 30_000, origin: { actor: "agent" as const } }

describe.skipIf(!python)("python variable inspection", () => {
  test("reads variables without changing the execution count or the namespace", async () => {
    await withKernel(async (identity) => {
      const first = await KernelRuntime.execute(identity, "x = 1", person)
      expect(first.executionCount).toBe(1)
      const vars = await KernelRuntime.inspect(identity, { timeoutMs: 200 })
      expect(vars).toEqual({ x: "int" })
      await KernelRuntime.inspect(identity, { timeoutMs: 200 })
      const after = await KernelRuntime.execute(
        identity,
        "sorted(k for k in globals() if not k.startswith('__'))",
        agent,
      )
      // Two inspections in between: the count only advanced for the real run.
      expect(after.executionCount).toBe(2)
      const result = after.outputs.find((item) => item.type === "result")?.data?.["text/plain"]
      expect(result).toBe("['x']")
    })
  }, 60_000)

  test("describes values by type and size, skipping private names, modules, functions and classes", async () => {
    await withKernel(async (identity) => {
      const code = [
        "import os",
        "items = list(range(12))",
        "table = {'a': 1, 'b': 2}",
        "name = 'hello'",
        "ratio = 0.5",
        "nothing = None",
        "_hidden = 3",
        "def helper(): pass",
        "class Thing: pass",
        "class DataFrame:",
        "    shape = (1204, 9)",
        "DataFrame.__module__ = 'pandas.core.frame'",
        "df = DataFrame()",
        "class Boom:",
        "    @property",
        "    def shape(self): raise RuntimeError('no')",
        "boom = Boom()",
      ].join("\n")
      await KernelRuntime.execute(identity, code, person)
      const vars = await KernelRuntime.inspect(identity, { timeoutMs: 200 })
      expect(vars).toMatchObject({
        items: "list len 12",
        table: "dict len 2",
        name: "str len 5",
        ratio: "float",
        nothing: "None",
        df: "DataFrame 1,204×9",
        boom: "Boom",
      })
      for (const hidden of ["os", "_hidden", "helper", "Thing", "DataFrame", "Boom", "__builtins__"]) {
        expect(vars).not.toHaveProperty(hidden)
      }
    })
  }, 60_000)

  test.skipIf(!hasNumpy)(
    "describes numpy arrays by shape and dtype",
    async () => {
      await withKernel(async (identity) => {
        await KernelRuntime.execute(identity, "import numpy as np\narr = np.zeros((3, 4))", person)
        const vars = await KernelRuntime.inspect(identity, { timeoutMs: 200 })
        expect(vars?.arr).toBe("ndarray (3, 4) float64")
      })
    },
    60_000,
  )

  test("a person run without output records created and changed variables", async () => {
    await withKernel(async (identity, history) => {
      await KernelRuntime.execute(identity, "y = [1, 2, 3]", person)
      await KernelRuntime.execute(identity, "y = y[:1]\nz = 2", person)
      await KernelRuntime.execute(identity, "print(y)", person)
      const runs = await history()
      expect(runs[0].variables).toEqual([{ name: "y", descriptor: "list len 3" }])
      expect(runs[1].variables).toEqual([
        { name: "y", descriptor: "list len 1", previous: "list len 3" },
        { name: "z", descriptor: "int" },
      ])
      // A run with output carries its output summary, not variables.
      expect(runs[2].variables).toBeUndefined()
    })
  }, 60_000)

  test("agent runs record no variables, and do not leak into the next person run", async () => {
    await withKernel(async (identity, history) => {
      await KernelRuntime.execute(identity, "a = 1", person)
      await KernelRuntime.execute(identity, "b = 2", agent)
      await KernelRuntime.execute(identity, "c = 3", person)
      const runs = await history()
      expect(runs[1].variables).toBeUndefined()
      // `b` was created by the agent, so the person's run reports only `c`.
      expect(runs[2].variables).toEqual([{ name: "c", descriptor: "int" }])
    })
  }, 60_000)

  test("a timed-out inspection gives up, and the late reply does not disturb the next run", async () => {
    await withKernel(async (identity) => {
      const slow = [
        "import time",
        "class Slow:",
        "    @property",
        "    def shape(self):",
        "        time.sleep(0.6)",
        "        return (1, 1)",
        "s = Slow()",
      ].join("\n")
      await KernelRuntime.execute(identity, slow, agent)
      expect(await KernelRuntime.inspect(identity, { timeoutMs: 100 })).toBeUndefined()
      const next = await KernelRuntime.execute(identity, "40 + 2", agent)
      expect(next.outputs.find((item) => item.type === "result")?.data?.["text/plain"]).toBe("42")
      expect(next.executionCount).toBe(2)
      await KernelRuntime.execute(identity, "del s", agent)
      expect(await KernelRuntime.inspect(identity, { timeoutMs: 200 })).toEqual({})
    })
  }, 60_000)

  test("inspection while a run is executing is skipped and the run keeps its summary", async () => {
    await withKernel(async (identity, history) => {
      await KernelRuntime.execute(identity, "import time", agent)
      const running = KernelRuntime.execute(identity, "time.sleep(1.5)\nprint('slept')", person)
      const deadline = Date.now() + 10_000
      while (KernelRuntime.status(identity).state !== "running" && Date.now() < deadline) await Bun.sleep(10)
      expect(await KernelRuntime.inspect(identity, { timeoutMs: 200 })).toBeUndefined()
      const result = await running
      expect(result.ok).toBe(true)
      const runs = await history()
      const last = runs[runs.length - 1]
      expect(last.status).toBe("succeeded")
      expect(last.summaryLine).toContain("slept")
    })
  }, 60_000)
})
