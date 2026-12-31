import { test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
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
  for (const [name, install] of [
    ["npm", ["npm.cmd", "install", "prettier@3"]],
    ["bun", [process.execPath, "add", "prettier@3"]],
    ["fake", undefined],
  ] as const) {
    const dir = path.join(root, `my ${name}`)
    await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true })
    await Bun.write(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { prettier: "3" } }))
    if (install) await Bun.spawn([...install], { cwd: dir, stdout: "ignore", stderr: "inherit" }).exited
    else await Bun.write(path.join(dir, "node_modules", ".bin", "prettier.cmd"), "@echo x> formatted.txt\r\n")
    console.log(name, (await fs.readdir(path.join(dir, "node_modules", ".bin"))).join(" "))
    for (const sandboxed of [false, true]) {
      await Bun.write(path.join(dir, "a.js"), "const   a=1")
      await show(
        `bun x, ${name}`,
        dir,
        process.execPath,
        ["x", "prettier", "--write", path.join(dir, "a.js")],
        { BUN_BE_BUN: "1" },
        sandboxed,
      )
      console.log(
        "   ",
        JSON.stringify(await Bun.file(path.join(dir, "a.js")).text()),
        await Bun.file(path.join(dir, "formatted.txt")).exists(),
      )
      await fs.rm(path.join(dir, "formatted.txt"), { force: true })
    }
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
