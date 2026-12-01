import { describe, expect, test } from "bun:test"
import os from "os"
import path from "path"
import { Instance } from "../../../src/project/instance"
import { ExecutionHistory } from "../../../src/science/execution/history"
import { KernelRuntime, type KernelIdentity } from "../../../src/science/kernel/registry"
import { PYTHON_KERNEL_SCRIPT } from "../../../src/tool/notebook"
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

/** Variables are attached after the run returns: poll the journal for them. */
const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 10_000): Promise<T> => {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await read()
    if (done(value) || Date.now() > deadline) return value
    await Bun.sleep(20)
  }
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
        "import time",
        "class Slow:",
        "    @property",
        "    def shape(self):",
        "        time.sleep(2)",
        "        return (1, 1)",
        "slow = Slow()",
        "class Tracked(list):",
        "    def __len__(self):",
        "        global len_called",
        "        len_called = True",
        "        return 0",
        "tracked = Tracked([1, 2])",
      ].join("\n")
      await KernelRuntime.execute(identity, code, person)
      const began = Date.now()
      const vars = await KernelRuntime.inspect(identity, { timeoutMs: 200 })
      // Outside the known array libraries, shape is never read: no 2 s sleep.
      expect(Date.now() - began).toBeLessThan(1000)
      expect(vars).toMatchObject({
        items: "list len 12",
        table: "dict len 2",
        name: "str len 5",
        ratio: "float",
        nothing: "None",
        df: "DataFrame 1,204×9",
        boom: "Boom",
        slow: "Slow",
        tracked: "Tracked",
      })
      const check = await KernelRuntime.execute(identity, "'len_called' in globals()", agent)
      // A user __len__ override is never called by the inspector.
      expect(check.outputs.find((item) => item.type === "result")?.data?.["text/plain"]).toBe("False")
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
      const runs = await until(history, (runs) => runs.length === 3 && runs[1].variables !== undefined)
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
      const runs = await until(history, (runs) => runs.length === 3 && runs[2].variables !== undefined)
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
        "Slow.__module__ = 'numpy.fake'",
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

  test("an agent run queued behind a person run never shows up in the next person run", async () => {
    await withKernel(async (identity, history) => {
      // Submitted together: the agent's run is queued while the person's first
      // run (and its snapshot) is still in flight.
      await Promise.all([
        KernelRuntime.execute(identity, "a = 1", person),
        KernelRuntime.execute(identity, "b = 2", agent),
        KernelRuntime.execute(identity, "c = 3", person),
      ])
      const runs = await until(
        history,
        (runs) => runs.length === 3 && runs[0].variables !== undefined && runs[2].variables !== undefined,
      )
      const byCode = Object.fromEntries(runs.map((run) => [run.code.status === "available" ? run.code.value : "", run]))
      expect(byCode["a = 1"]?.variables).toEqual([{ name: "a", descriptor: "int" }])
      expect(byCode["b = 2"]?.variables).toBeUndefined()
      expect(byCode["c = 3"]?.variables).toEqual([{ name: "c", descriptor: "int" }])
    })
  }, 60_000)

  test("the person's result is returned without waiting for the variable snapshot", async () => {
    await withKernel(async (identity, history) => {
      const slow = [
        "import time",
        "class Slow:",
        "    @property",
        "    def shape(self):",
        "        time.sleep(1)",
        "        return (1, 1)",
        "Slow.__module__ = 'numpy.fake'",
      ].join("\n")
      await KernelRuntime.execute(identity, slow, agent)
      const began = Date.now()
      const result = await KernelRuntime.execute(identity, "s = Slow()", person)
      const returned = Date.now() - began
      expect(result.ok).toBe(true)
      expect(returned).toBeLessThan(900)
      const runs = await until(history, (runs) => runs[1]?.variables !== undefined)
      expect(Date.now() - began).toBeGreaterThanOrEqual(1000)
      expect(runs[1].variables).toEqual([{ name: "s", descriptor: "Slow 1×1" }])
    })
  }, 60_000)
})

describe.skipIf(!python)("python worker snapshot frames", () => {
  test("a snapshot follows each result, and is skipped while more input is waiting", async () => {
    const dir = await import("fs/promises").then((fs) => fs.mkdtemp(path.join(os.tmpdir(), "os-inspect-")))
    const script = path.join(dir, "kernel.py")
    await Bun.write(script, PYTHON_KERNEL_SCRIPT)
    const proc = Bun.spawn([python!, "-u", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    try {
      // Both cells in one write: when the first finishes, the second is already waiting.
      proc.stdin.write("a = 1\n__OPENSCIENCE_CODE_END__\nb = [1, 2]\n__OPENSCIENCE_CODE_END__\n")
      await proc.stdin.flush()
      let out = ""
      const reader = proc.stdout.getReader()
      const deadline = Date.now() + 15_000
      while ((out.match(/__OPENSCIENCE_SNAPSHOT_END__/g)?.length ?? 0) < 2 && Date.now() < deadline) {
        const chunk = await reader.read()
        if (chunk.done) break
        out += new TextDecoder().decode(chunk.value)
      }
      const frames = [...out.matchAll(/__OPENSCIENCE_SNAPSHOT_START__\n(.*)\n__OPENSCIENCE_SNAPSHOT_END__/g)].map(
        (match) => JSON.parse(match[1]!),
      )
      expect(frames).toHaveLength(2)
      expect(frames[0]).toMatchObject({ complete: false, skipped: true })
      expect(frames[1]).toEqual({ vars: { a: "int", b: "list len 2" }, complete: true })
      const counts = [...out.matchAll(/"execution_count": (\d+)/g)].map((match) => Number(match[1]))
      expect(counts).toEqual([1, 2])
    } finally {
      proc.kill()
      await import("fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }))
    }
  }, 30_000)
})
