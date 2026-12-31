import { test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { BunProc } from "../../src/bun"
import { Sandbox } from "../../src/sandbox/sandbox"
import { OpenScience } from "../../src/openscience"

test("probe", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.homedir(), "probe ")))
  const show = async (
    name: string,
    dir: string,
    file: string,
    args: string[],
    environment?: Record<string, string>,
    sandboxed = true,
  ) => {
    const wrapped = sandboxed
      ? Sandbox.wrapArgv({
          file,
          args,
          workspace: [dir],
          readable: [dir],
          unreadable: OpenScience.kernelSensitivePaths(),
          environment,
          options: { enabled: true, network: "deny", onUnavailable: "error" },
        } as any)
      : ({ file, args, environment } as any)
    const start = performance.now()
    const child = Bun.spawn([wrapped.file, ...wrapped.args], {
      cwd: dir,
      env: { ...OpenScience.kernelEnv(process.env), ...wrapped.environment } as any,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const timer = setTimeout(() => child.kill(), 40_000)
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    console.log(
      `## ${name}${sandboxed ? "" : " (no sandbox)"}: exit ${await child.exited}, ${Math.round(performance.now() - start)} ms ${JSON.stringify((out + err).slice(0, 900))}`,
    )
    clearTimeout(timer)
    if (sandboxed) Sandbox.cleanup(wrapped)
  }
  const dir2 = path.join(root, "my tools")
  await fs.mkdir(dir2)
  await Bun.write(path.join(dir2, "package.json"), "{}")
  await Bun.spawn(
    ["npm.cmd", "install", "prettier@3", "@biomejs/biome@2", "oxfmt", "typescript-language-server", "typescript"],
    { cwd: dir2, stdout: "ignore", stderr: "inherit" },
  ).exited
  const file = path.join(dir2, "a.js")
  for (const args of [
    ["prettier", "--write", file],
    ["@biomejs/biome", "check", "--write", file],
    ["oxfmt", file],
    ["typescript-language-server", "--version"],
  ])
    for (const sandboxed of [false, true]) {
      await Bun.write(file, "const   a=1")
      const direct = await BunProc.direct(["x", ...args], dir2, dir2)
      await show(args[0], dir2, process.execPath, direct, { BUN_BE_BUN: "1" }, sandboxed)
      console.log("   ", JSON.stringify(await Bun.file(file).text()))
    }
  const dir = path.join(root, "my r")
  await fs.mkdir(dir)
  await Bun.write(
    path.join(dir, "a.R"),
    `cat("R", 40 + 2, "\\n"); con <- file("stdin"); open(con, blocking = TRUE); cat(length(readLines(con)), tempdir(), "\\n"); png("p.png"); plot(1); invisible(dev.off()); cat(file.exists("p.png"))`,
  )
  const rscript = Bun.which("Rscript")
  console.log("Rscript", rscript)
  if (rscript)
    for (const sandboxed of [false, true])
      await show("Rscript", dir, rscript, ["--vanilla", path.join(dir, "a.R")], undefined, sandboxed)
}, 300_000)
