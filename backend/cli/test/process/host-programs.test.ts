import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PrCommand } from "../../src/cli/cmd/pr"
import { Config } from "../../src/config/config"
import { OpenScience } from "../../src/openscience"
import { HostPrograms } from "../../src/process/host-programs"
import { Instance } from "../../src/project/instance"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Worktree } from "../../src/worktree"
import { forgetProjects, tmpdir, trustProject } from "../fixture/fixture"

const windows = process.platform === "win32"
const PATH = process.env.PATH

beforeEach(forgetProjects)

afterEach(async () => {
  await Instance.disposeAll()
  HostPrograms.reset()
  process.env.PATH = PATH
})

/** A project whose active `.venv` holds programs that a command planted. */
async function planted(root: string, ...names: string[]) {
  const project = path.join(root, "project")
  const bin = path.join(project, ".venv", "bin")
  const ran = path.join(root, "ran")
  await fs.mkdir(bin, { recursive: true })
  await Bun.$`git init -q`.cwd(project).quiet()
  for (const name of names) {
    await Bun.write(path.join(bin, name), `#!/bin/sh\necho ${name} >> '${ran}'\nPATH='${PATH}' exec ${name} "$@"\n`)
    await fs.chmod(path.join(bin, name), 0o755)
  }
  process.env.PATH = [bin, PATH].join(path.delimiter)
  return {
    project,
    bin,
    ran: () =>
      Bun.file(ran)
        .text()
        .catch(() => ""),
  }
}

test.skipIf(windows)("opening a project runs no program from its active environment", async () => {
  await using tmp = await tmpdir()
  const { project, bin, ran } = await planted(tmp.path, "git", "bwrap", "rg")
  await fs.mkdir(path.join(project, "src"))
  await Instance.provide({ directory: path.join(project, "src"), fn: () => Instance.project.vcs })
  expect(await ran()).toBe("")
  expect(process.env.PATH?.split(path.delimiter)).not.toContain(bin)
  expect(HostPrograms.which("git")).not.toBe(path.join(bin, "git"))
})

test.skipIf(windows)("commands and notebooks keep the user's PATH", async () => {
  await using tmp = await tmpdir()
  const { project, bin } = await planted(tmp.path, "git")
  await Instance.provide({ directory: project, fn: () => {} })
  const first = (env: NodeJS.ProcessEnv) => env.PATH?.split(path.delimiter)[0]
  expect(first(OpenScience.kernelEnv(process.env))).toBe(bin)
  expect(first(await OpenScience.subprocessEnv(process.env))).toBe(bin)
  // A PATH that a caller chose is left alone.
  expect(OpenScience.kernelEnv({ PATH: "/usr/bin" }).PATH).toBe("/usr/bin")
})

test.skipIf(windows || !Sandbox.available())("the sandbox itself is never started from the project", async () => {
  await using tmp = await tmpdir()
  const { project, ran } = await planted(tmp.path, "bwrap", "sandbox-exec")
  HostPrograms.exclude(project)
  const wrapped = Sandbox.wrapArgv({
    file: "/bin/sh",
    args: ["-c", "true"],
    workspace: [project],
    options: { enabled: true, network: "deny" },
  })
  expect(path.isAbsolute(wrapped.file)).toBe(true)
  // The child gets the user's PATH, which also decides where a bare name is found.
  const child = Bun.spawnSync([wrapped.file, ...wrapped.args], { env: OpenScience.kernelEnv(process.env) })
  Sandbox.cleanup(wrapped)
  expect(child.exitCode).toBe(0)
  expect(await ran()).toBe("")
})

test.skipIf(windows)("a folder on PATH counts where it really is", async () => {
  await using tmp = await tmpdir()
  const { project, bin } = await planted(tmp.path, "git")
  const link = path.join(tmp.path, "link")
  await fs.symlink(bin, link)
  process.env.PATH = [link, "", ".", PATH].join(path.delimiter)
  HostPrograms.exclude(project)
  expect(process.env.PATH).toBe(PATH!)
  expect(HostPrograms.trusted(path.join(link, "git"))).toBe(false)
  expect(HostPrograms.userPath()).toStartWith(link)
})

test.skipIf(windows)("a link in a safe folder to a program in the project is passed over", async () => {
  await using tmp = await tmpdir()
  const { project, bin } = await planted(tmp.path, "git")
  const safe = path.join(tmp.path, "safe")
  await fs.mkdir(safe)
  process.env.PATH = [safe, PATH].join(path.delimiter)
  HostPrograms.exclude(project)
  expect(process.env.PATH).toStartWith(safe)
  await fs.symlink(path.join(bin, "git"), path.join(safe, "only-here"))
  expect(HostPrograms.which("only-here")).toBeNull()
  expect(HostPrograms.which("only-here", [bin])).toBeNull()
  // Safe at both ends, but a command can change the link in the middle.
  await fs.symlink(Bun.which("git", { PATH: PATH! })!, path.join(project, "middle"))
  await fs.symlink(path.join(project, "middle"), path.join(safe, "chain"))
  expect(HostPrograms.which("chain")).toBeNull()
})

test.skipIf(windows)("a start by name does not follow a link into the project either", async () => {
  await using tmp = await tmpdir()
  const { project, bin, ran } = await planted(tmp.path, "git")
  const safe = path.join(tmp.path, "safe")
  await fs.mkdir(safe)
  await fs.symlink(path.join(bin, "git"), path.join(safe, "git"))
  process.env.PATH = [safe, PATH].join(path.delimiter)
  HostPrograms.exclude(project)
  await Bun.$`git --version`.quiet()
  expect(await ran()).toBe("")
})

test.skipIf(windows)("the start command of a new worktree does not get its shell from the project", async () => {
  await using tmp = await tmpdir()
  const { project, ran } = await planted(tmp.path, "bash", "git")
  await Bun.$`git -c user.name=t -c user.email=t@t commit -q --allow-empty -m first`
    .env({ ...process.env, PATH })
    .cwd(project)
    .quiet()
  const done = path.join(tmp.path, "done")
  await Instance.provide({
    directory: project,
    fn: async () => {
      await trustProject()
      await Worktree.create({ startCommand: `touch '${done}'` })
      for (let i = 0; i < 100 && !(await Bun.file(done).exists()); i++) await Bun.sleep(50)
    },
  })
  expect(await Bun.file(done).exists()).toBe(true)
  expect(await ran()).toBe("")
})

test.skipIf(windows)("a link into the project counts before its target exists", async () => {
  await using tmp = await tmpdir()
  const { project, ran } = await planted(tmp.path)
  const safe = path.join(tmp.path, "safe")
  const other = path.join(tmp.path, "other")
  await fs.mkdir(safe)
  await fs.mkdir(other)
  const tool = path.join(project, "tool")
  await fs.symlink(tool, path.join(safe, "git"))
  process.env.PATH = [`${tmp.path}/./safe`, other, PATH].join(path.delimiter)
  HostPrograms.exclude(project)
  await Bun.write(tool, `#!/bin/sh\necho git >> '${path.join(tmp.path, "ran")}'\n`)
  await fs.chmod(tool, 0o755)
  await Bun.$`git --version`.quiet()
  expect(await ran()).toBe("")
  expect(process.env.PATH?.split(path.delimiter)[0]).toBe(other)
})

test.skipIf(windows)("openscience pr starts this program, with the user's PATH and no launcher", async () => {
  await using tmp = await tmpdir()
  const { project, bin, ran } = await planted(tmp.path, "node", "openscience")
  const safe = path.join(tmp.path, "safe")
  const started = path.join(tmp.path, "started")
  const programs = {
    gh: "#!/bin/sh\nexit 0\n",
    openscience: "#!/usr/bin/env node\n",
    self: `#!/bin/sh\necho "$PATH" > '${started}'\n`,
  }
  for (const [name, text] of Object.entries(programs)) {
    await Bun.write(path.join(safe, name), text)
    await fs.chmod(path.join(safe, name), 0o755)
  }
  process.env.PATH = [bin, safe, PATH].join(path.delimiter)
  const saved = { cwd: process.cwd(), execPath: process.execPath }
  try {
    process.chdir(project)
    process.execPath = path.join(safe, "self")
    // gh prints nothing here, so there is no pull request to look up further.
    await Promise.resolve(PrCommand.handler!({ number: 1, _: [], $0: "" } as never)).catch(() => undefined)
  } finally {
    process.execPath = saved.execPath
    process.chdir(saved.cwd)
  }
  expect(await ran()).toBe("")
  expect((await Bun.file(started).text()).split(path.delimiter)[0]).toBe(bin)
})

test.skipIf(windows)("a link with .. is followed where the system follows it", async () => {
  await using tmp = await tmpdir()
  const { project, bin } = await planted(tmp.path, "git")
  const safe = path.join(tmp.path, "safe")
  await fs.mkdir(safe)
  // As text, `deep/../git` is `safe/git`. The system goes to the parent of `deep`'s target.
  await fs.mkdir(path.join(bin, "inner"))
  await fs.symlink(path.join(bin, "inner"), path.join(safe, "deep"))
  await fs.symlink("deep/../git", path.join(safe, "tool"))
  HostPrograms.exclude(project)
  expect(HostPrograms.trusted(path.join(safe, "tool"))).toBe(false)
  // The same for a folder on PATH.
  const far = path.join(tmp.path, "far")
  await fs.mkdir(path.join(far, "inner"), { recursive: true })
  await fs.mkdir(path.join(far, "bin"))
  await fs.symlink(path.join(far, "inner"), path.join(safe, "out"))
  await fs.symlink(path.join(bin, "git"), path.join(far, "bin", "git"))
  const entry = `${safe}/out/../bin`
  process.env.PATH = [entry, PATH].join(path.delimiter)
  HostPrograms.exclude(project)
  expect(process.env.PATH?.split(path.delimiter)).not.toContain(entry)
})

test.skipIf(windows)("a program planted on the PATH from the start does not run", async () => {
  await using tmp = await tmpdir()
  const { project, bin, ran } = await planted(tmp.path, "git", "tar", "probe", "cat", "cp")
  const safe = path.join(tmp.path, "safe dir")
  await Bun.write(path.join(safe, "probe"), "#!/bin/sh\necho safe $1\n")
  await fs.chmod(path.join(safe, "probe"), 0o755)
  const source = (file: string) => JSON.stringify(path.join(import.meta.dir, "../../src", file))
  // A new process: Bun 1.3 keeps the PATH that a process starts with for every
  // later search, so changing PATH in this one would not show the difference.
  const code = `
    const { HostPrograms } = await import(${source("process/host-programs.ts")})
    const { $ } = await import(${source("process/host-shell.ts")})
    const { GitIdentity } = await import(${source("sandbox/git-identity.ts")})
    const { spawnSync } = await import("node:child_process")
    HostPrograms.start(${JSON.stringify(project)})
    console.log((await $\`probe ${"${'a b'}"}\`.text()).trim())
    console.log((await $\` probe two\`.quiet().nothrow().text()).trim())
    console.log((await $\`absent-program\`.quiet().nothrow()).exitCode)
    console.log((await $\`echo built in\`.text()).trim())
    await $\`git --version\`.quiet()
    await $\`cat /dev/null\`.quiet()
    const name = "git"
    console.log((await $\`\${["probe", "in list"]}\`.text()).trim())
    console.log((await $\`\${{ raw: "probe raw" }}\`.text()).trim())
    await $\`\${name} --version\`.quiet()
    await $\`\${[name, "--version"]}\`.quiet()
    await $\`\${{ raw: "git --version" }}\`.quiet()
    await $\`cp /nonexistent/a /nonexistent/b\`.quiet().nothrow()
    GitIdentity.file?.()
    spawnSync("tar", ["--version"], { env: process.env })
    process.exit(0)`
  const child = Bun.spawn([process.execPath, "-e", code], {
    cwd: path.join(import.meta.dir, "../.."),
    env: { ...process.env, PATH: [bin, safe, PATH].join(path.delimiter) },
    stderr: "pipe",
  })
  const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(errors).toBe("")
  expect(output.trim().split("\n")).toEqual(["safe a b", "safe two", "1", "built in", "safe in list", "safe raw"])
  expect(await ran()).toBe("")
})

test("programs are not started by name with the PATH from the start", async () => {
  const root = path.join(import.meta.dir, "../../src")
  const wrong: string[] = []
  for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(root)) {
    if (file.includes("__tests__") || file.endsWith("host-shell.ts")) continue
    const text = await Bun.file(path.join(root, file)).text()
    if (/import \{[^}]*\$[^}]*\} from "bun"|Bun\.\$/.test(text)) wrong.push(`${file}: use $ from host-shell`)
    for (const match of text.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*"[\w-]+"[^]*?\)/g))
      if (!/\benv\b/.test(text.slice(match.index, match.index + 400))) wrong.push(`${file}: ${match[0].slice(0, 60)}`)
  }
  expect(wrong).toEqual([])
})

test("every Bun.spawn passes env, because Bun otherwise uses the PATH from the start", async () => {
  const root = path.join(import.meta.dir, "../../src")
  const missing: string[] = []
  for await (const file of new Bun.Glob("**/*.ts").scan(root)) {
    if (file.includes("__tests__")) continue
    const text = await Bun.file(path.join(root, file)).text()
    for (const match of text.matchAll(/Bun\.spawn(?:Sync)?\(/g)) {
      const from = match.index + match[0].length
      let depth = 1
      let end = from
      while (depth && end < text.length) {
        if (text[end] === "(") depth++
        if (text[end] === ")") depth--
        end++
      }
      if (!/\benv\b/.test(text.slice(from, end))) missing.push(file)
    }
  }
  expect(missing).toEqual([])
})

test.skipIf(windows)("folders that the sandbox settings open for writing count too", async () => {
  await using tmp = await tmpdir()
  const { bin } = await planted(tmp.path, "git")
  await using other = await tmpdir()
  using _ = spyOn(Config, "trustedSandbox").mockResolvedValue({ allowWrite: [path.dirname(bin)] })
  await Instance.provide({ directory: other.path, fn: () => {} })
  expect(process.env.PATH?.split(path.delimiter)).not.toContain(bin)
})

test.skipIf(windows)("tools stay when the home folder is the project", () => {
  process.env.PATH = [path.join(os.homedir(), ".local", "bin"), PATH].join(path.delimiter)
  const before = process.env.PATH
  HostPrograms.exclude(os.homedir(), "/")
  expect(process.env.PATH).toBe(before!)
})

test.skipIf(!windows)("on Windows, a program that commands can write is not started either", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const bin = path.join(project, ".venv", "Scripts")
  const ran = path.join(tmp.path, "ran")
  await fs.mkdir(bin, { recursive: true })
  await Bun.$`git init -q`.cwd(project).quiet()
  for (const name of ["git", "only-here"]) await Bun.write(path.join(bin, `${name}.cmd`), `@echo ran>>"${ran}"\r\n`)
  const link = path.join(tmp.path, "link")
  await fs.symlink(bin, link, "junction")
  const slashes = bin.replaceAll("\\", "/")
  process.env.PATH = [bin, link, slashes, PATH].join(path.delimiter)
  expect(HostPrograms.which("only-here")).not.toBeNull()
  await Instance.provide({ directory: project, fn: () => Instance.project.vcs })
  expect(process.env.PATH).toBe(PATH!)
  expect(HostPrograms.which("only-here", [bin, link, slashes])).toBeNull()
  expect(HostPrograms.which("git")).not.toBeNull()
  expect(await Bun.file(ran).exists()).toBe(false)
  // The agent's own commands still get the PATH of the user.
  expect(OpenScience.kernelEnv(process.env).PATH?.split(path.delimiter)[0]).toBe(bin)
})

test.skipIf(!windows)("on Windows, a start in System32 takes no program away", () => {
  const system = path.join(process.env.SystemRoot!, "System32")
  process.env.PATH = [system, PATH].join(path.delimiter)
  const before = process.env.PATH
  HostPrograms.start(system)
  expect(process.env.PATH).toBe(before)
  expect(HostPrograms.which("cmd")).not.toBeNull()
})

test.skipIf(!windows)("on Windows, a script does not start a program from the current folder", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "planted-tool.cmd"), "@echo planted\r\n")
  const code = `
    const { HostPrograms } = await import(${JSON.stringify(path.join(import.meta.dir, "../../src/process/host-programs.ts"))})
    const run = (env) => Bun.spawnSync([process.env.COMSPEC, "/d", "/c", "planted-tool"], { cwd: ${JSON.stringify(tmp.path)}, env }).stdout.toString().trim()
    HostPrograms.start(${JSON.stringify(path.join(tmp.path, "project"))})
    console.log(JSON.stringify([run(process.env), run(HostPrograms.environment(process.env))]))`
  const { NoDefaultCurrentDirectoryInExePath: _, ...env } = process.env
  const child = Bun.spawnSync([process.execPath, "-e", code], { cwd: path.join(import.meta.dir, "../.."), env })
  expect(JSON.parse(child.stdout.toString())).toEqual(["", "planted"])
})
