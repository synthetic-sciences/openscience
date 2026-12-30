import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Agent } from "../../src/agent/agent"
import { BUILTIN_AGENTS } from "../../src/agent/builtin"
import { Config } from "../../src/config/config"
import { Instance } from "../../src/project/instance"
import { tmpdir, trustProject } from "../fixture/fixture"

afterEach(async () => {
  await fs.rm(process.env.OPENSCIENCE_TEST_MANAGED_CONFIG_DIR!, { recursive: true, force: true })
})

/** What Claude Code and similar tools write: `skills` is not a list. */
const other = (name: string) => `---\nname: ${name}\ndescription: d\nskills:\n  x: true\n---\nBody`

async function within(files: Record<string, string>, fn: (directory: string) => Promise<void>) {
  await using tmp = await tmpdir({ git: true })
  for (const [file, text] of Object.entries(files)) await Bun.write(path.join(tmp.path, file), text)
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await trustProject()
      await fn(tmp.path)
    },
  })
}

test("the list of built-in agents is complete", () =>
  within({}, async () => {
    const native = (await Agent.list()).filter((agent) => agent.native).map((agent) => agent.name)
    expect(native.toSorted()).toEqual([...BUILTIN_AGENTS].toSorted())
  }))

test("an agent file with a wrong field leaves out that agent, and the others work", () =>
  within(
    {
      ".openscience/agents/scout.md": other("scout"),
      ".openscience/agents/good.md": "---\ndescription: d\nmode: subagent\n---\nBody",
    },
    async (directory) => {
      expect(await Agent.get("scout")).toBeUndefined()
      expect((await Agent.get("good"))?.mode).toBe("subagent")
      expect(await Agent.get("research")).toBeDefined()
      expect(await Config.skippedAgents()).toEqual([
        {
          name: "scout",
          path: path.join(directory, ".openscience/agents/scout.md"),
          issues: expect.stringContaining("skills: "),
          local: true,
        },
      ])
    },
  ))

test("it stays out when another file defines it too, unless an administrator does", async () => {
  const files = {
    ".openscience/agents/scout.md": "---\nskills:\n  x: true\npermission:\n  bash: deny\n---\nBody",
    "openscience.json": JSON.stringify({ agent: { scout: { description: "d", mode: "subagent" } } }),
  }
  await within(files, async () => expect(await Agent.get("scout")).toBeUndefined())
  const managed = process.env.OPENSCIENCE_TEST_MANAGED_CONFIG_DIR!
  await Bun.write(path.join(managed, "openscience.json"), files["openscience.json"])
  await within(files, async () => expect(await Agent.get("scout")).toBeDefined())
})

test("a wrong file that changes a built-in agent still stops the start", async () => {
  for (const [file, name] of [
    ["research", "research"],
    ["mine", "biology"],
    ["plan", "mine"],
  ])
    await within({ [`.openscience/agents/${file}.md`]: other(name!) }, async () => {
      await expect(Config.get()).rejects.toMatchObject({ name: "ConfigInvalidError" })
    })
})
