import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tarProgram } from "../../src/util/tar"
import { tmpdir } from "../fixture/fixture"

test("packs and reads an archive by its absolute path, whatever tar comes first in PATH", async () => {
  await using tmp = await tmpdir()
  // The tar of Git Bash reads the `C:` of a Windows path as the name of a computer.
  const git = process.platform === "win32" ? path.join("C:\\", "Program Files", "Git", "usr", "bin") : undefined
  const env = { ...process.env, PATH: [git, process.env.PATH].filter(Boolean).join(path.delimiter) }
  const source = path.join(tmp.path, "source")
  const archive = path.join(tmp.path, "packed.tar")
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, "input.txt"), "packed\n")

  const run = async (...args: string[]) => {
    const proc = Bun.spawn([tarProgram(), ...args], { env, stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code, stderr).toBe(0)
    return stdout
  }
  await run("-cf", archive, "-C", source, ".")
  expect(await run("-xOf", archive, "--", "./input.txt")).toBe("packed\n")
})

test("other systems use the tar in PATH", () => {
  expect(tarProgram(false)).toBe("tar")
})
