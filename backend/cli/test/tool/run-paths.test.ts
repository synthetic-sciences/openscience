import { ComputeJobs } from "../../src/compute/jobs"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { renameSync, symlinkSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Config } from "../../src/config/config"
import { Literature } from "../../src/research/literature"
import { Instance } from "../../src/project/instance"
import { SignInStorage } from "../../src/sign-in-storage"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { BashTool } from "../../src/tool/bash"
import { EditTool } from "../../src/tool/edit"
import { assertExternalDirectory } from "../../src/tool/external-directory"
import { GlobTool } from "../../src/tool/glob"
import { GrepTool } from "../../src/tool/grep"
import { LiteratureTool } from "../../src/tool/literature"
import { ListTool } from "../../src/tool/ls"
import { NetworkCommands } from "../../src/tool/network-commands"
import { PythonTool } from "../../src/tool/notebook"
import { ReadTool } from "../../src/tool/read"
import type { Tool } from "../../src/tool/tool"
import { GitRead } from "../../src/sandbox/git-read"
import { VisualChannel } from "../../src/visual/channel"
import { WriteTool } from "../../src/tool/write"
import { executionSession, fullAccessExecution, sandboxedExecution, tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

const denied = (message: string) => (error: unknown) =>
  SessionFilesystem.DeniedError.isInstance(error) && error.message.includes(message)
const HIDDEN = denied("is hidden in this run (--sandbox-hide)")
const READONLY = denied("is read-only in this run (--sandbox-read)")

type Fixture = {
  session: Session.Info
  project: string
  at: (value: string) => string
  /** The folder questions that were asked. */
  asked: string[]
  /** Runs a tool; a refusal comes back as the error. */
  run: (tool: { init: Tool.Info["init"] }, params: Record<string, unknown>) => Promise<any>
}

async function setup(
  fn: (input: Fixture) => Promise<void>,
  options: { deny?: boolean; onAsk?: (permission: string) => Promise<void> } = {},
) {
  await using outside = await tmpdir()
  await using tmp = await tmpdir({ git: true })
  const root = await fs.realpath(outside.path)
  const project = await fs.realpath(tmp.path)
  const at = (value: string) => path.join(root, value)
  for (const file of ["data/a.txt", "data/out/b.txt", "data/run [1]/key.txt", "one.txt", "two.txt"])
    await Bun.write(at(file), "needle\n")
  await Instance.provide({
    directory: project,
    fn: async () => {
      const session = await executionSession()
      const asked: string[] = []
      const ctx = {
        sessionID: session.id,
        messageID: "",
        callID: "",
        agent: "research",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => {},
        ask: async (request: { permission: string; patterns: string[] }) => {
          await options.onAsk?.(request.permission)
          if (request.permission !== "external_directory") return
          asked.push(...request.patterns)
          if (options.deny) throw new Error("a deny rule refused this folder")
        },
      } as unknown as Tool.Context
      const run: Fixture["run"] = async (tool, params) =>
        (await tool.init()).execute(params as never, ctx).catch((error: unknown) => error)
      try {
        await fn({ session, project, at, asked, run })
      } finally {
        RunPaths.reset()
        await Session.remove(session.id)
      }
    },
  })
}

/** `data` is readable, `data/out` and the file `one.txt` are writable, `data/run [1]` is hidden. */
function rules(input: Fixture) {
  RunPaths.set({
    read: [input.at("data")],
    "read-write": [input.at("data/out"), input.at("one.txt")],
    hide: [input.at("data/run [1]")],
  })
  RunPaths.own([input.project])
}

const patch = (...lines: string[]) => ({ patchText: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") })
const update = (file: string, from: string, to: string) => patch(`*** Update File: ${file}`, "@@", `-${from}`, `+${to}`)

describe("file tools and the paths of one run", () => {
  test.skipIf(!Sandbox.available())("a granted path is used with no question, a file as well as a folder", async () => {
    await setup(async (input) => {
      rules(input)
      const { run, at } = input
      expect((await run(ReadTool, { filePath: at("data/a.txt") })).output).toContain("needle")
      expect((await run(GrepTool, { pattern: "needle", path: at("data") })).output).toContain("a.txt")
      expect((await run(GlobTool, { pattern: "**/*.txt", path: at("data") })).output).toContain("a.txt")
      expect((await run(ListTool, { path: at("data") })).output).toContain("a.txt")

      expect((await run(WriteTool, { filePath: at("data/out/new.txt"), content: "one\n" })).output).toBeDefined()
      expect((await run(ApplyPatchTool, update(at("data/out/new.txt"), "one", "two"))).output).toBeDefined()
      expect(await Bun.file(at("data/out/new.txt")).text()).toBe("two\n")

      await run(ReadTool, { filePath: at("one.txt") })
      const edited = await run(EditTool, { filePath: at("one.txt"), oldString: "needle", newString: "pin" })
      expect(edited.output).toBeDefined()
      expect(await Bun.file(at("one.txt")).text()).toBe("pin\n")
      expect(input.asked).toEqual([])

      // Every other folder still asks.
      await run(ReadTool, { filePath: at("two.txt") })
      expect(input.asked).toEqual([at("*")])
    })
  })

  test("a write to a read-only path is refused before any question, even in an approved folder", async () => {
    await setup(async (input) => {
      const { run, at, project, session } = input
      await SessionFilesystem.grant({ sessionID: session.id, path: at("."), access: "write", scope: "session" })
      await Bun.write(path.join(project, "config.yaml"), "needle\n")
      await fs.symlink(at("data"), path.join(project, "link"))
      RunPaths.set({ read: [at("data"), path.join(project, "config.yaml")] })
      RunPaths.own([project])
      for (const file of [at("data/a.txt"), path.join(project, "link/a.txt"), path.join(project, "config.yaml")]) {
        expect((await run(ReadTool, { filePath: file })).output).toContain("needle")
        expect(await run(WriteTool, { filePath: file, content: "x" })).toSatisfy(READONLY)
        expect(await run(EditTool, { filePath: file, oldString: "needle", newString: "x" })).toSatisfy(READONLY)
        expect(await run(ApplyPatchTool, update(file, "needle", "x"))).toSatisfy(READONLY)
        expect(await run(ApplyPatchTool, patch(`*** Delete File: ${file}`))).toSatisfy(READONLY)
        expect(await Bun.file(file).text()).toBe("needle\n")
      }
      expect(await run(WriteTool, { filePath: at("data/new.txt"), content: "x" })).toSatisfy(READONLY)
      expect(input.asked).toEqual([])
    })
  })

  test("every tool refuses a hidden path, by its name, through a symlink, and inside the project", async () => {
    await setup(async (input) => {
      const { run, at, project, session } = input
      await SessionFilesystem.grant({ sessionID: session.id, path: at("."), access: "write", scope: "session" })
      await Bun.write(path.join(project, "private/key.txt"), "needle\n")
      await fs.symlink(at("data/run [1]"), path.join(project, "link"))
      RunPaths.set({ hide: [at("data/run [1]"), path.join(project, "private")] })
      RunPaths.own([project])
      for (const folder of [at("data/run [1]"), path.join(project, "link"), path.join(project, "private")]) {
        const file = path.join(folder, "key.txt")
        expect(await run(ReadTool, { filePath: file })).toSatisfy(HIDDEN)
        expect(await run(WriteTool, { filePath: file, content: "x" })).toSatisfy(HIDDEN)
        expect(await run(WriteTool, { filePath: path.join(folder, "new"), content: "x" })).toSatisfy(HIDDEN)
        expect(await run(EditTool, { filePath: file, oldString: "needle", newString: "x" })).toSatisfy(HIDDEN)
        expect(await run(ApplyPatchTool, update(file, "needle", "x"))).toSatisfy(HIDDEN)
        expect(await run(GrepTool, { pattern: "needle", path: folder })).toSatisfy(HIDDEN)
        expect(await run(GlobTool, { pattern: "*", path: folder })).toSatisfy(HIDDEN)
        expect(await run(ListTool, { path: folder })).toSatisfy(HIDDEN)
        expect(await Bun.file(file).text()).toBe("needle\n")
      }
      expect(input.asked).toEqual([])
    })
  })

  test("a bypass does not skip the rule", async () => {
    await setup(async (input) => {
      rules(input)
      const ctx = { sessionID: input.session.id, ask: async () => {} } as unknown as Tool.Context
      const attempt = (file: string, access: "read" | "write") =>
        assertExternalDirectory(ctx, input.at(file), { bypass: true, access }).catch((error) => error)
      expect(await attempt("data/run [1]/key.txt", "read")).toSatisfy(HIDDEN)
      expect(await attempt("data/a.txt", "write")).toSatisfy(READONLY)
    })
  })

  test.skipIf(!Sandbox.available())(
    "a search above a hidden folder leaves it out, with glob characters in its name",
    async () => {
      await setup(async (input) => {
        const { run, at, project } = input
        await Bun.write(path.join(project, "private/key.txt"), "needle\n")
        await Bun.write(path.join(project, "open.txt"), "needle\n")
        RunPaths.set({ read: [at("data")], hide: [at("data/run [1]"), path.join(project, "private")] })
        RunPaths.own([project])
        for (const [folder, shown] of [
          [at("data"), "a.txt"],
          [project, "open.txt"],
        ] as const) {
          for (const result of [
            await run(GrepTool, { pattern: "needle", path: folder }),
            await run(GrepTool, { pattern: "needle", path: folder, include: "*.txt" }),
            await run(GlobTool, { pattern: "**/*.txt", path: folder }),
            await run(ListTool, { path: folder }),
          ]) {
            expect(result.output).toContain(shown)
            expect(result.output).not.toContain("key.txt")
          }
        }
      })
    },
  )

  // The desktop shell opens and writes project files in its own process.
  test("the visual and browser tools have no desktop shell to use", () => {
    const keys = {
      OPENSCIENCE_DESKTOP_VISUAL_URL: "http://127.0.0.1:1",
      OPENSCIENCE_DESKTOP_VISUAL_TOKEN: "a".repeat(64),
    }
    const before = Object.keys(keys).map((key) => [key, process.env[key]] as const)
    Object.assign(process.env, keys)
    try {
      RunPaths.reset()
      expect(VisualChannel.available()).toBe(true)
      RunPaths.set({ read: [import.meta.dir] })
      expect(VisualChannel.available()).toBe(false)
    } finally {
      for (const [key, value] of before) value === undefined ? delete process.env[key] : (process.env[key] = value)
    }
  })
})

/** Puts a link to `target` where the folder `name` was. A sandboxed command can do this at any moment. */
async function swap(name: string, target: string) {
  await fs.rename(name, `${name}-moved`)
  await fs.symlink(target, name)
}

describe("a folder that becomes a link after the check", () => {
  for (const [name, tool, params] of [
    ["grep", GrepTool, { pattern: "needle" }],
    ["glob", GlobTool, { pattern: "**/*" }],
    ["list", ListTool, {}],
  ] as const) {
    test.skipIf(!Sandbox.available())(`${name} shows nothing of the hidden folder`, async () => {
      await setup(async ({ project, at, run }) => {
        const folder = path.join(project, "x")
        await Bun.write(path.join(folder, "plain.txt"), "needle\n")
        RunPaths.set({ hide: [at("data/run [1]")] })
        RunPaths.own([project])
        // The last step before the search starts, after every check of the path.
        const real = SignInStorage.exclusions
        const spy = spyOn(SignInStorage, "exclusions").mockImplementation(async (root) => {
          const result = await real(root)
          await swap(folder, at("data/run [1]"))
          return result
        })
        const result = await run(tool, { ...params, path: folder }).finally(() => spy.mockRestore())
        expect(await Bun.file(path.join(folder, "key.txt")).exists()).toBe(true)
        expect(String(result.output ?? result)).not.toContain("key.txt")
        expect(String(result.output ?? result)).not.toContain("Line 1")
      })
    })
  }

  test.skipIf(!Sandbox.available())("a search of one file and of a folder still gives its results", async () => {
    await setup(async ({ project, at, run }) => {
      await Bun.write(path.join(project, "sub/a b.txt"), "one\nneedle\n")
      RunPaths.set({ hide: [at("data/run [1]")] })
      RunPaths.own([project])
      const file = path.join(project, "sub/a b.txt")
      expect((await run(GrepTool, { pattern: "needle", path: file })).output).toContain(`${file}:\n  Line 2: needle`)
      expect((await run(GrepTool, { pattern: "needle", path: project })).output).toContain(`${file}:\n  Line 2: needle`)
      expect((await run(GlobTool, { pattern: "sub/*.txt", path: project })).output).toBe(file)
      expect((await run(ListTool, { path: project })).output).toContain("a b.txt")
      expect((await run(GrepTool, { pattern: "needle", path: path.join(project, "none") })).message).toContain(
        "No such file or directory",
      )
    })
  })

  test.skipIf(!Sandbox.available())("bash makes no folder in a read-only path", async () => {
    await using _ = await sandboxedExecution()
    await setup(async ({ project, at, run }) => {
      const folder = path.join(project, "x")
      await fs.mkdir(folder)
      RunPaths.set({ read: [at("data")] })
      RunPaths.own([project])
      // A step between the check of the working folder and its creation.
      const spy = spyOn(NetworkCommands, "detect").mockImplementation(() => {
        renameSync(folder, `${folder}-moved`)
        symlinkSync(at("data"), folder)
        return undefined
      })
      await run(BashTool, { command: "true", workdir: path.join(folder, "new"), description: "start" }).finally(() =>
        spy.mockRestore(),
      )
      expect((await fs.lstat(folder)).isSymbolicLink()).toBe(true)
      expect((await fs.readdir(at("data"))).toSorted()).toEqual(["a.txt", "out", "run [1]"])

      const made = path.join(project, "deep/new")
      expect((await run(BashTool, { command: "pwd", workdir: made, description: "start" })).output).toContain(made)
    })
  })

  test("apply_patch neither reads a hidden file nor writes in a read-only folder", async () => {
    const state: { swap?: () => Promise<void> } = {}
    await setup(
      async ({ project, at, run }) => {
        await Bun.write(path.join(project, "x/old.txt"), "old\n")
        await Bun.write(path.join(project, "y/key.txt"), "plain\n")
        RunPaths.set({ read: [at("data")], hide: [at("data/run [1]")] })
        RunPaths.own([project])
        const before = await fs.readdir(at("data"))
        // The approval question comes after the check of each path.
        state.swap = () => swap(path.join(project, "x"), at("data"))
        const added = await run(ApplyPatchTool, patch(`*** Add File: ${path.join(project, "x/sub/new.txt")}`, "+text"))
        expect(added).toBeInstanceOf(Error)
        expect(await fs.readdir(at("data"))).toEqual(before)

        // The last check before the tool reads the file.
        const real = Instance.containsCanonicalPath
        const spy = spyOn(Instance, "containsCanonicalPath").mockImplementation(async (file) => {
          spy.mockRestore()
          const inside = await real(file)
          await swap(path.join(project, "y"), at("data/run [1]"))
          return inside
        })
        const failed = await run(ApplyPatchTool, update(path.join(project, "y/key.txt"), "absent", "x"))
        expect(failed).toBeInstanceOf(Error)
        expect(failed.message).not.toContain("needle")
      },
      {
        onAsk: async (permission) => {
          if (permission !== "edit") return
          const next = state.swap
          state.swap = undefined
          await next?.()
        },
      },
    )
  })

  test("literature reads the file that was checked", async () => {
    await setup(async ({ project, at, run }) => {
      await Bun.write(path.join(project, "x/paper.pdf"), "%PDF-1.5 plain")
      await Bun.write(at("data/run [1]/paper.pdf"), "%PDF-1.5 needle")
      RunPaths.set({ hide: [at("data/run [1]")] })
      RunPaths.own([project])
      const seen: string[] = []
      const extract = spyOn(Literature, "extract").mockImplementation(async (file) => {
        seen.push(await Bun.file(file).text())
        return undefined
      })
      const real = Literature.resolve
      const resolve = spyOn(Literature, "resolve").mockImplementation(async (reference, signal) => {
        await swap(path.join(project, "x"), at("data/run [1]"))
        return real(reference, signal)
      })
      await run(LiteratureTool, { action: "read", ref: path.join(project, "x/paper.pdf") }).finally(() => {
        extract.mockRestore()
        resolve.mockRestore()
      })
      expect(seen.join()).not.toContain("needle")
    })
  })
})

describe("bash and the paths of one run", () => {
  test.skipIf(!Sandbox.available())("asks nothing for a granted folder, even under a deny rule", async () => {
    await using _ = await sandboxedExecution()
    await setup(
      async (input) => {
        rules(input)
        const { run, at } = input
        const read = await run(BashTool, { command: `cat ${at("data/a.txt")}`, description: "read" })
        expect(read.output).toContain("needle")
        const inside = await run(BashTool, { command: "cat a.txt", workdir: at("data"), description: "read" })
        expect(inside.output).toContain("needle")
        const moved = await run(BashTool, { command: `cd ${at("data")} && cat a.txt`, description: "read" })
        expect(moved.output).toContain("needle")
        const wrote = await run(BashTool, {
          command: "echo new > c.txt && cat c.txt",
          workdir: at("data/out"),
          description: "write",
        })
        expect(wrote.output).toContain("new")
        const file = await run(BashTool, { command: `touch ${at("one.txt")}`, description: "touch" })
        expect(file.metadata.exit).toBe(0)
        expect(input.asked).toEqual([])

        // The deny rule still holds for every other folder.
        const other = await run(BashTool, { command: `cat ${at("two.txt")}`, description: "read" })
        expect(other.message).toContain("a deny rule refused")
        expect(input.asked).toEqual([at("*")])
      },
      { deny: true },
    )
  })

  test.skipIf(!Sandbox.available())("refuses a write, a new folder and a hidden folder", async () => {
    await using _ = await sandboxedExecution()
    await setup(async (input) => {
      const { run, at, session, project } = input
      await Bun.write(path.join(project, "private/key.txt"), "needle\n")
      RunPaths.set({
        read: [at("data")],
        "read-write": [at("data/out")],
        hide: [at("data/run [1]"), path.join(project, "private")],
      })
      RunPaths.own([project])
      const bash = (command: string, workdir?: string) => run(BashTool, { command, workdir, description: "try" })
      expect(await bash(`rm ${at("data/a.txt")}`)).toSatisfy(READONLY)
      expect(await bash(`touch ${at("data/new.txt")}`)).toSatisfy(READONLY)
      expect(await bash("rm .", at("data"))).toSatisfy(READONLY)
      expect(await bash("true", at("data/new"))).toSatisfy(READONLY)
      expect(await Bun.file(at("data/new")).exists()).toBe(false)
      expect(await bash("true", at("data/run [1]"))).toSatisfy(HIDDEN)
      expect(await bash("true", path.join(project, "private/new"))).toSatisfy(HIDDEN)
      expect(await fs.readdir(path.join(project, "private"))).toEqual(["key.txt"])

      // Outside the run's paths a workdir still needs write access.
      await fs.mkdir(at("other"))
      await SessionFilesystem.grant({ sessionID: session.id, path: at("other"), access: "read", scope: "session" })
      expect((await bash("true", at("other"))).message).toContain("External write paths must be connected")
      expect((await bash(`touch ${at("two.txt")}`)).message).toContain("External write paths must be connected")
      expect(input.asked).toEqual([])
    })
  })
})

// Commands and code open files themselves: here only the sandbox holds the rules.
describe("processes and the paths of one run", () => {
  test.skipIf(!Sandbox.available())(
    "a command and Python code meet the same rules",
    async () => {
      await using _ = await sandboxedExecution()
      await setup(async (input) => {
        const { run, at, session, project } = input
        const local = path.join(project, "config.yaml")
        const secret = path.join(project, "private/key.txt")
        await Bun.write(local, "local\n")
        await Bun.write(secret, "needle\n")
        RunPaths.set({
          read: [local, at("data")],
          "read-write": [at("data/out")],
          hide: [path.join(project, "private")],
        })
        // The session may write in the parent folder; the run's rule is narrower.
        await SessionFilesystem.grant({ sessionID: session.id, path: at("."), access: "write", scope: "session" })
        RunPaths.own([project])
        const open = [path.join(project, "new.txt"), at("new.txt"), at("data/out/new.txt")]
        const closed = [local, at("data/a.txt"), at("data/new.txt")]

        const quoted = (files: string[]) => files.map((file) => `"${file}"`).join(" ")
        // The names come from variables, so no check of the command text applies.
        const shell = await run(BashTool, {
          command: `for f in ${quoted([...open, ...closed])}; do g=$f; echo bash >> "$g"; done; s="${secret}"; cat "$s"; cat "${at("data/a.txt")}"`,
          description: "try",
        })
        expect(shell.output).toContain("needle")
        expect(shell.output.split("needle")).toHaveLength(2)
        for (const file of open) expect(await Bun.file(file).text()).toBe("bash\n")

        const python = await run(PythonTool, {
          code: [
            `for f in ${JSON.stringify([...open, ...closed])}:`,
            "    try:",
            "        open(f, 'a').write('python\\n')",
            "    except OSError as e:",
            "        print('refused', f)",
            "try:",
            `    print(open(${JSON.stringify(secret)}).read())`,
            "except OSError:",
            "    print('no secret')",
            `print(open(${JSON.stringify(at("data/a.txt"))}).read())`,
          ].join("\n"),
        })
        for (const file of closed) expect(python.output).toContain(`refused ${file}`)
        expect(python.output).toContain("no secret")
        expect(python.output.split("needle")).toHaveLength(2)
        for (const file of open) expect(await Bun.file(file).text()).toBe("bash\npython\n")

        expect(await Bun.file(local).text()).toBe("local\n")
        expect(await Bun.file(at("data/a.txt")).text()).toBe("needle\n")
        expect(await Bun.file(at("data/new.txt")).exists()).toBe(false)
      })
    },
    60_000,
  )

  test.skipIf(!Sandbox.available())(
    "a search does not start while a command has closed the way to a hidden folder",
    async () => {
      await using _ = await sandboxedExecution()
      await setup(async ({ run, project }) => {
        const parent = path.join(project, "parent")
        await Bun.write(path.join(parent, "private/key.txt"), "needle\n")
        await Bun.write(path.join(project, "open/a.txt"), "nothing\n")
        RunPaths.set({ hide: [path.join(parent, "private")] })
        RunPaths.own([project])
        // A command would open the folder again and swap in a link while ripgrep runs.
        await fs.chmod(parent, 0o000)
        try {
          const result = await run(GrepTool, { pattern: "needle", path: path.join(project, "open") })
          expect(String(result.message)).toContain("cannot enforce the sandbox paths of this run")
        } finally {
          await fs.chmod(parent, 0o755)
        }
        const again = await run(GrepTool, { pattern: "needle", path: project })
        expect(again.output).not.toContain("key.txt")
      })
    },
  )
})

test.skipIf(!Sandbox.available())(
  "a search works in a project below a home folder that is a git repository",
  async () => {
    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir({ git: true })
    const home = await fs.realpath(tmp.path)
    const project = path.join(home, "work", "project")
    await Bun.write(path.join(project, "a.txt"), "needle")
    await Bun.write(path.join(project, "private", "b.txt"), "needle hidden")
    using _ = spyOn(os, "homedir").mockReturnValue(home)
    await Instance.provide({
      directory: project,
      fn: async () => {
        expect(Instance.worktree).toBe(home)
        const session = await executionSession()
        RunPaths.set({ hide: ["private"] }, project)
        const ctx = { sessionID: session.id, abort: AbortSignal.any([]), metadata: () => {}, ask: async () => {} }
        const result = await (await GrepTool.init()).execute({ pattern: "needle", path: project }, ctx as never)
        expect(result.output).toContain("a.txt")
        expect(result.output).not.toContain("hidden")
      },
    })
  },
)

test.skipIf(!Sandbox.available())("host helpers work when only this project uses the sandbox", async () => {
  await using _off = await fullAccessExecution()
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      expect((await Config.trustedSandbox()).enabled).toBe(false)
      await Bun.write(path.join(tmp.path, "private", "a.txt"), "x")
      RunPaths.set({ hide: ["private"] }, tmp.path)
      expect((await GitRead.run(["status", "--porcelain"], tmp.path)).code).toBe(0)
    },
  })
})

test.skipIf(!Sandbox.available())(
  "a notebook and a local job get the variables and the first folder of the run",
  async () => {
    await using _ = await sandboxedExecution()
    await using tmp = await tmpdir({ git: true })
    await using state = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    await Bun.write(path.join(bin, "campaign"), "#!/bin/sh\necho own-$SCIENTIST_WORKER\n")
    await fs.chmod(path.join(bin, "campaign"), 0o755)
    RunPaths.set({ env: ["SCIENTIST_WORKER=one"], path: [bin] })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const python = await PythonTool.init()
        const cell = await python.execute(
          {
            code: "import subprocess; print(subprocess.run(['campaign'], capture_output=True, text=True).stdout)",
            timeout: 30_000,
          },
          {
            sessionID: session.id,
            messageID: "message_variables",
            callID: "call_variables",
            agent: "research",
            abort: new AbortController().signal,
            messages: [],
            metadata() {},
            async ask() {},
          },
        )
        expect(cell.output).toContain("own-one")

        const options = { root: state.path, projectDirectory: tmp.path, workspace: tmp.path }
        const job = await ComputeJobs.start(
          { name: "Variables", command: "campaign > job.txt", target: { kind: "local" }, sessionID: session.id },
          options,
        )
        expect((await ComputeJobs.wait(job.id, { ...options, timeout: 10_000 })).status).toBe("succeeded")
        expect(await Bun.file(path.join(tmp.path, "job.txt")).text()).toBe("own-one\n")
      },
    })
  },
  60_000,
)
