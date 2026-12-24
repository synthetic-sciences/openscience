import { expect, test } from "bun:test"
import path from "node:path"
import { Instance } from "../../src/project/instance"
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

test.skipIf(process.platform === "win32")("a trial ends on time when a program writes errors for ever", async () => {
  const started = performance.now()
  const result = await run("yes >&2", 500)
  expect(result.code).toBeNull()
  expect(performance.now() - started).toBeLessThan(5_000)
})
