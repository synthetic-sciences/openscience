import { expect, test } from "bun:test"
import { spawn } from "child_process"
import { ProcessInput } from "../../src/util/process-input"

test("a child that exits without reading its input only reports its exit status", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: ["pipe", "ignore", "ignore"] })
  const exit = new Promise((resolve) => child.once("exit", resolve))
  ProcessInput.send(child.stdin, "x".repeat(8 * 1024 * 1024))
  expect(await exit).toBe(3)
  await Bun.sleep(50)
})
