import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Instance } from "../../src/project/instance"
import { SessionFilesystem } from "../../src/session/filesystem"
import { EditTool } from "../../src/tool/edit"
import { GlobTool } from "../../src/tool/glob"
import { GrepTool } from "../../src/tool/grep"
import { ListTool } from "../../src/tool/ls"
import { ReadTool } from "../../src/tool/read"
import { WriteTool } from "../../src/tool/write"
import { tmpdir } from "../fixture/fixture"

// The person approves every request here, an outside folder above the
// browser's sign-in storage included: the tools must still keep out of it.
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

const saved = {
  partitions: process.env.OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS,
  config: process.env.XDG_CONFIG_HOME,
}

afterEach(() => {
  for (const [key, value] of [
    ["OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS", saved.partitions],
    ["XDG_CONFIG_HOME", saved.config],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

/** A fake ~/.config holding the shell's user data (sign-ins, downloads, the
 * web partition) beside an ordinary app's settings, all containing "needle". */
async function profile(root: string) {
  const config = path.join(root, "config")
  const user = path.join(config, "@synsci", "desktop")
  const cookies = path.join(user, "Partitions", "openscience-web", "Cookies")
  await Bun.write(cookies, "needle session=abc")
  await Bun.write(path.join(user, "web-signins.json"), '{"needle":true}')
  await Bun.write(path.join(user, "web-downloads", "paper.pdf"), "needle")
  await Bun.write(path.join(config, "other", "app.conf"), "needle = 1")
  process.env.XDG_CONFIG_HOME = config
  process.env.OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS = path.join(user, "Partitions")
  return { config, user, cookies }
}

const denied = (error: unknown) => SessionFilesystem.DeniedError.isInstance(error)

describe("the browser's sign-in storage", () => {
  test("read, write and edit refuse a file under Partitions even with ~/.config approved", async () => {
    await using home = await tmpdir()
    await using project = await tmpdir({ git: true })
    const files = await profile(home.path)
    await Instance.provide({
      directory: project.path,
      fn: async () => {
        const read = await ReadTool.init()
        const write = await WriteTool.init()
        const edit = await EditTool.init()
        expect(await read.execute({ filePath: files.cookies }, ctx).catch((error) => error)).toSatisfy(denied)
        expect(
          await read.execute({ filePath: path.join(files.user, "web-signins.json") }, ctx).catch((error) => error),
        ).toSatisfy(denied)
        expect(
          await write.execute({ filePath: files.cookies, content: "replaced" }, ctx).catch((error) => error),
        ).toSatisfy(denied)
        expect(
          await write
            .execute({ filePath: path.join(files.user, "Partitions", "new.txt"), content: "x" }, ctx)
            .catch((error) => error),
        ).toSatisfy(denied)
        expect(
          await edit
            .execute({ filePath: files.cookies, oldString: "needle", newString: "pin" }, ctx)
            .catch((error) => error),
        ).toSatisfy(denied)
        expect(await Bun.file(files.cookies).text()).toBe("needle session=abc")
        // An ordinary file beside it in the approved folder still reads.
        const other = await read.execute({ filePath: path.join(files.config, "other", "app.conf") }, ctx)
        expect(other.output).toContain("needle = 1")
      },
    })
  })

  test("grep, glob and ls over an approved ~/.config never list or match inside Partitions", async () => {
    await using home = await tmpdir()
    await using project = await tmpdir({ git: true })
    const files = await profile(home.path)
    await Instance.provide({
      directory: project.path,
      fn: async () => {
        const grep = await GrepTool.init()
        const found = await grep.execute({ pattern: "needle", path: files.config }, ctx)
        expect(found.output).toContain("app.conf")
        expect(found.output).not.toContain("Partitions")
        expect(found.output).not.toContain("web-signins")
        expect(found.output).not.toContain("web-downloads")
        // An include pattern naming the store does not reopen it.
        const named = await grep.execute({ pattern: "needle", path: files.config, include: "Cookies" }, ctx)
        expect(named.output).toBe("No matching content found")

        const glob = await GlobTool.init()
        const all = await glob.execute({ pattern: "**/*", path: files.config }, ctx)
        expect(all.output).toContain("app.conf")
        expect(all.output).not.toContain("Partitions")
        expect(all.output).not.toContain("web-signins")
        expect(all.output).not.toContain("web-downloads")
        const cookies = await glob.execute({ pattern: "**/Cookies", path: files.config }, ctx)
        expect(cookies.output).toBe("No files found")

        const list = await ListTool.init()
        const tree = await list.execute({ path: files.config }, ctx)
        expect(tree.output).toContain("app.conf")
        expect(tree.output).not.toContain("Partitions")
        expect(tree.output).not.toContain("web-signins")
        expect(tree.output).not.toContain("web-downloads")

        // Searching inside the store itself is refused outright.
        expect(
          await grep.execute({ pattern: "needle", path: path.join(files.user, "Partitions") }, ctx).catch((e) => e),
        ).toSatisfy(denied)
        expect(await list.execute({ path: path.join(files.user, "web-downloads") }, ctx).catch((e) => e)).toSatisfy(
          denied,
        )
        expect(
          await glob.execute({ pattern: "*", path: path.join(files.user, "Partitions") }, ctx).catch((e) => e),
        ).toSatisfy(denied)
      },
    })
  })

  test.skipIf(process.platform === "win32")(
    "a symlink in the project pointing into Partitions is refused",
    async () => {
      await using home = await tmpdir()
      await using project = await tmpdir({ git: true })
      const files = await profile(home.path)
      await fs.symlink(files.cookies, path.join(project.path, "notes.txt"))
      await fs.symlink(path.join(files.user, "Partitions"), path.join(project.path, "data"))
      await Instance.provide({
        directory: project.path,
        fn: async () => {
          const read = await ReadTool.init()
          expect(await read.execute({ filePath: path.join(project.path, "notes.txt") }, ctx).catch((e) => e)).toSatisfy(
            denied,
          )
          expect(
            await read
              .execute({ filePath: path.join(project.path, "data", "openscience-web", "Cookies") }, ctx)
              .catch((e) => e),
          ).toSatisfy(denied)
          const grep = await GrepTool.init()
          const found = await grep.execute({ pattern: "needle", path: project.path }, ctx)
          expect(found.output).toBe("No matching content found")
        },
      })
    },
  )
})
