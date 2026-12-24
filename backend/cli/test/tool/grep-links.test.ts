import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Instance } from "../../src/project/instance"
import { RunSearch } from "../../src/sandbox/run-search"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { SignInStorage } from "../../src/sign-in-storage"
import { GlobTool } from "../../src/tool/glob"
import { GrepTool } from "../../src/tool/grep"
import { ListTool } from "../../src/tool/ls"
import { sandboxedExecution, tmpdir } from "../fixture/fixture"

afterEach(() => Instance.disposeAll())

const ctx = {
  sessionID: "test",
  messageID: "",
  callID: "",
  agent: "research",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
}

/** Search `target` while a command replaces it with a link after the check. */
async function swapped(target: string, tool: "grep" | "glob" | "list" = "grep") {
  await using _sandbox = await sandboxedExecution()
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const outside = path.join(tmp.path, "outside")
  await fs.mkdir(path.join(project, "data"), { recursive: true })
  await fs.mkdir(outside)
  await fs.writeFile(path.join(project, "data", "notes.txt"), "needle in the project")
  await fs.writeFile(path.join(outside, "notes.txt"), "needle outside")
  await fs.writeFile(path.join(outside, "secret-name.txt"), "")
  return await Instance.provide({
    directory: project,
    fn: async () => {
      const search = async () => {
        if (tool === "glob") return (await GlobTool.init()).execute({ pattern: "**/*", path: target }, ctx)
        if (tool === "list") return (await ListTool.init()).execute({ path: path.join(project, target) }, ctx)
        return (await GrepTool.init()).execute({ pattern: "needle", path: target }, ctx)
      }
      const before = await search()
      const original = SignInStorage.exclusions
      using _ = spyOn(SignInStorage, "exclusions").mockImplementation(async (root) => {
        const result = await original(root)
        await fs.rename(path.join(project, target), path.join(project, "old"))
        await fs.symlink(path.join(outside, path.relative("data", target)), path.join(project, target))
        return result
      })
      const after = await search().then(
        (value) => value.output,
        (error) => String(error),
      )
      return { before: before.output, after }
    },
  })
}

test.skipIf(!Sandbox.available()).each(["data", "data/notes.txt"])(
  "a search of %s does not follow a link that replaces it after the check",
  async (target) => {
    const result = await swapped(target)
    expect(result.before).toContain("needle in the project")
    expect(result.after).not.toContain("needle outside")
  },
)

test.skipIf(!Sandbox.available()).each(["glob", "list"] as const)(
  "%s does not show names through a link that replaces the folder after the check",
  async (tool) => {
    const result = await swapped("data", tool)
    expect(result.before).toContain("notes.txt")
    expect(result.after).not.toContain("secret-name.txt")
  },
)

test.skipIf(!Sandbox.available())(
  "a session searches its own folder, and not a folder that it was not given",
  async () => {
    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir()
    await using other = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const session = await Session.create({})
        const scratch = await fs.realpath(await SessionFilesystem.workspace(session.id))
        await fs.writeFile(path.join(scratch, "notes.txt"), "needle in scratch")
        const found = await (
          await GrepTool.init()
        ).execute({ pattern: "needle", path: scratch }, { ...ctx, sessionID: session.id })
        expect(found.output).toContain("needle in scratch")
        const wrap = RunSearch.wrapper({ sessionID: session.id, target: other.path })
        await expect(wrap(["/usr/bin/true"], other.path)).rejects.toThrow(
          "not inside a folder that this session may read",
        )
      },
    })
  },
)
