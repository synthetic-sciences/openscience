import { expect, test } from "bun:test"
import path from "path"
import { Instance } from "../../src/project/instance"
import { ProjectTrust } from "../../src/project/trust"
import { SystemPrompt } from "../../src/session/system"
import { Skill } from "../../src/skill"
import { tmpdir } from "../fixture/fixture"

const cli = path.join(import.meta.dir, "..", "..")
const repo = path.join(cli, "..", "..")
const dir = path.join(cli, "skills", "core", "visual-engine")
const shell = path.join(repo, "frontend", "desktop")

const read = (file: string) => Bun.file(file).text()

test("the visual-engine skill is in the core index and its page contract names visualState, visualTime and visualPaper", async () => {
  // Bundled skills are off in tests, so the skill is installed into a project and indexed as at runtime.
  await using tmp = await tmpdir({
    git: true,
    init: async (root) => {
      await Bun.write(
        path.join(root, ".openscience", "skill", "visual-engine", "SKILL.md"),
        Bun.file(path.join(dir, "SKILL.md")),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const status = await ProjectTrust.status(Instance.project)
      await ProjectTrust.update(Instance.project, { trusted: true, root: status.root })
      const skill = await Skill.get("visual-engine")
      expect(skill?.category).toBe("core")
      expect(skill?.allowed_tools).toContain("visual")
      expect(skill?.summary?.length ?? 999).toBeLessThan(120)
      // In the desktop app (its channel present); without it the skill is hidden (web-browsing.test.ts).
      process.env.OPENSCIENCE_DESKTOP_VISUAL_URL = "http://127.0.0.1:1"
      process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = "a".repeat(64)
      const index = await SystemPrompt.coreSkills([])
        .finally(() => {
          delete process.env.OPENSCIENCE_DESKTOP_VISUAL_URL
          delete process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN
        })
        .then((text) => text!.split("\n"))
      expect(index).toContain(`- visual-engine: ${skill!.summary}`)
      // The lead line says when to load it.
      expect(index[1]).toContain("visual-engine")
    },
  })

  // Every page hook the desktop shell calls is named in the page contract.
  const contract = await read(path.join(dir, "references", "page-contract.md"))
  const code = await Promise.all(
    ["figure.mjs", "cdp-page.mjs", "cdp.mjs"].map((file) => read(path.join(shell, "src", "visual", file))),
  )
  const hooks = [...new Set(code.join("\n").match(/window\.visual\w+(?:\??\.\w+)?/g))].map((hook) =>
    hook.replace(/^window\./, "").replace("?.", "."),
  )
  expect(hooks).toEqual(
    expect.arrayContaining([
      "visualState",
      "visualState.restore",
      "visualTime.set",
      "visualPaper.enter",
      "visualFigure.raster",
    ]),
  )
  for (const hook of hooks) expect(contract).toContain(hook)

  // The libraries the skill names are exactly the ones the desktop app ships.
  const shipped = [
    ...(await read(path.join(shell, "script", "build-visual-libs.mjs"))).matchAll(/\["[^"]+", "[^"]+", "([^"]+)"\]/g),
  ]
    .map((match) => match[1])
    // The licence texts that go with them are not for pages to load.
    .filter((file) => !file.startsWith("licenses/"))
  expect(shipped).toContain("molstar.js")
  const text = (
    await Promise.all(
      ["SKILL.md", "references/page-contract.md", "references/templates.md"].map((file) => read(path.join(dir, file))),
    )
  ).join("\n")
  for (const file of shipped) expect(text).toContain(file)
  const named = [...text.matchAll(/\/_openscience\/lib\/([\w.-]+)/g)].map((match) => match[1])
  expect(named.length).toBeGreaterThan(0)
  for (const file of named) expect(shipped).toContain(file)
})
