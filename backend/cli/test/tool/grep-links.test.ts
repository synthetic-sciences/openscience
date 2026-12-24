import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Instance } from "../../src/project/instance"
import { Sandbox } from "../../src/sandbox/sandbox"
import { SignInStorage } from "../../src/sign-in-storage"
import { GrepTool } from "../../src/tool/grep"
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
async function swapped(target: string) {
  await using _sandbox = await sandboxedExecution()
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const outside = path.join(tmp.path, "outside")
  await fs.mkdir(path.join(project, "data"), { recursive: true })
  await fs.mkdir(outside)
  await fs.writeFile(path.join(project, "data", "notes.txt"), "needle in the project")
  await fs.writeFile(path.join(outside, "notes.txt"), "needle outside")
  return await Instance.provide({
    directory: project,
    fn: async () => {
      const grep = await GrepTool.init()
      const before = await grep.execute({ pattern: "needle", path: target }, ctx)
      const original = SignInStorage.exclusions
      using _ = spyOn(SignInStorage, "exclusions").mockImplementation(async (root) => {
        const result = await original(root)
        await fs.rename(path.join(project, target), path.join(project, "old"))
        await fs.symlink(path.join(outside, path.relative("data", target)), path.join(project, target))
        return result
      })
      const after = await grep.execute({ pattern: "needle", path: target }, ctx).then(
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
