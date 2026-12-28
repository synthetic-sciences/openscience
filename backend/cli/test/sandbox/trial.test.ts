import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Instance } from "../../src/project/instance"
import { Sandbox } from "../../src/sandbox/sandbox"
import { TaskName, attestPython } from "../../src/science/kernel/environment-manager"
import { KernelEnvironmentMutation } from "../../src/science/kernel/environment-mutation"
import { sandboxedExecution, tmpdir } from "../fixture/fixture"
import { trial } from "../../src/sandbox/trial"

const run = (script: string, timeoutMs?: number) =>
  Instance.provide({
    directory: path.join(import.meta.dir, "../.."),
    fn: () => trial(["/bin/sh", "-c", script], { timeoutMs }),
  })

test.skipIf(process.platform === "win32")("a trial keeps only the start of the error text", async () => {
  const result = await run("head -c 3000000 /dev/zero | tr '\\0' x >&2; echo done")
  expect(result.code).toBe(0)
  expect(result.output).toBe("done\n")
  expect(result.errors.length).toBe(64 * 1024)
})

test.skipIf(!Sandbox.available())("a trial does not see what an install planted in a managed environment", async () => {
  await using _sandbox = await sandboxedExecution()
  await using tmp = await tmpdir({ git: true })
  const ran = path.join(tmp.path, "ran")
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const prefix = KernelEnvironmentMutation.managedRoot("python", "planted")
      const binary = path.join(prefix, "bin", "python")
      try {
        await Bun.write(binary, `#!/bin/sh\necho ran > '${ran}'\necho ok\n`)
        await fs.chmod(binary, 0o755)
        expect(await attestPython(binary)).toBe(true)
      } finally {
        await fs.rm(prefix, { recursive: true, force: true })
      }
    },
  })
  expect(await Bun.file(ran).exists()).toBe(false)
})

test.skipIf(process.platform === "win32")("a trial ends on time when a program writes errors for ever", async () => {
  const started = performance.now()
  const result = await run("yes >&2", 500)
  expect(result.code).toBeNull()
  expect(performance.now() - started).toBeLessThan(5_000)
})

test("an environment cannot take the name of a starter in another letter case", () => {
  for (const name of ["python", "Python", "PYTHON", "r", "R"]) expect(TaskName.safeParse(name).success).toBe(false)
  expect(TaskName.safeParse("python-extra").success).toBe(true)
})
