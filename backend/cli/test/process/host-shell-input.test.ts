import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

/** `openscience run --stdin-messages` reads its stdin for the whole run. On
 * Windows a program that got the same stdin waited for that read to end. */
test("shell commands work while this process waits for its own stdin", async () => {
  await using tmp = await tmpdir()
  const module = path.join(import.meta.dir, "../../src/process/host-shell.ts")
  const code = `
    const { $ } = await import(${JSON.stringify(module)})
    void (async () => { for await (const _ of Bun.stdin.stream()); })()
    await Bun.sleep(500)
    const version = await $\`git --version\`.quiet().text()
    const created = await $\`git init \${"a b"}\`.quiet().nothrow()
    console.log(version.trim(), created.exitCode)
    process.exit(0)`
  const child = Bun.spawn([process.execPath, "-e", code], {
    cwd: tmp.path,
    env: process.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const timer = setTimeout(() => child.kill(), 10_000)
  const output = await new Response(child.stdout).text()
  clearTimeout(timer)
  expect(output).toMatch(/^git version .* 0\n$/)
})
