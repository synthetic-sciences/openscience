import { afterEach, expect, test } from "bun:test"
import path from "path"
import { Instance } from "../../src/project/instance"
import { ProjectTrust } from "../../src/project/trust"
import { SystemPrompt } from "../../src/session/system"
import { Skill } from "../../src/skill"
import PROMPT_SCIENCE from "../../src/agent/prompt/science.txt"
import { tmpdir } from "../fixture/fixture"

const dir = path.join(import.meta.dir, "..", "..", "skills", "core", "web-browsing")

/** The desktop shell's channel, as the app passes it to its sidecar. */
function desktop(on: boolean) {
  if (on) {
    process.env.OPENSCIENCE_DESKTOP_VISUAL_URL = "http://127.0.0.1:1"
    process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = "a".repeat(64)
  } else {
    delete process.env.OPENSCIENCE_DESKTOP_VISUAL_URL
    delete process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN
  }
}
afterEach(() => {
  desktop(false)
  delete process.env.OPENSCIENCE_DESKTOP_VISUAL_MODE
})

test("web-browsing is a core skill offered with the browser tool and the core index names it", async () => {
  // Bundled skills are off in tests, so the skill is installed into a project and indexed as at runtime.
  await using tmp = await tmpdir({
    git: true,
    init: async (root) => {
      await Bun.write(
        path.join(root, ".openscience", "skill", "web-browsing", "SKILL.md"),
        Bun.file(path.join(dir, "SKILL.md")),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const status = await ProjectTrust.status(Instance.project)
      await ProjectTrust.update(Instance.project, { trusted: true, root: status.root })
      desktop(true)
      const skill = await Skill.get("web-browsing")
      expect(skill?.category).toBe("core")
      expect(skill?.role).toBe("workflow")
      // Loading it keeps the browser, web fetch and the evidence recorder offered for the task.
      expect(skill?.allowed_tools).toEqual(expect.arrayContaining(["browser", "webfetch", "provenance_record"]))
      expect(skill?.summary).toBe("Use websites in the Browser pane when search and web fetch can't finish the work.")
      const index = (await SystemPrompt.coreSkills([]))!.split("\n")
      expect(index).toContain(`- web-browsing: ${skill!.summary}`)
      // The lead line says when to load it.
      expect(index[1]).toContain("web-browsing before using a website in the browser")
    },
  })
})

test("without the desktop app the browser and visuals are never mentioned: no index line, no skill to load, no science text", async () => {
  await using tmp = await tmpdir({
    git: true,
    init: async (root) => {
      for (const name of ["web-browsing", "visual-engine", "figures"])
        await Bun.write(
          path.join(root, ".openscience", "skill", name, "SKILL.md"),
          Bun.file(path.join(import.meta.dir, "..", "..", "skills", "core", name, "SKILL.md")),
        )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const status = await ProjectTrust.status(Instance.project)
      await ProjectTrust.update(Instance.project, { trusted: true, root: status.root })

      desktop(false)
      const web = (await SystemPrompt.coreSkills([]))!
      expect(web).not.toContain("web-browsing")
      expect(web).not.toContain("visual-engine")
      expect(web).toContain("generate-image before an illustration, a writing skill before drafting")
      const names = (await Skill.catalog([])).allowed.map((skill) => skill.name)
      expect(names).not.toContain("web-browsing")
      expect(names).not.toContain("visual-engine")
      const science = SystemPrompt.science()
      expect(science).not.toMatch(/browser|visual-engine|visual tool/)
      expect(science).toContain("never hand-drawn as TikZ, SVG or Graphviz. In every case, compile")
      // The same bytes on every call in the process (the prompt cache).
      expect(SystemPrompt.science()).toBe(science)
      expect(await SystemPrompt.coreSkills([])).toBe(web)

      desktop(true)
      // In the desktop app every fragment is there, exactly as written.
      expect(SystemPrompt.science()).toBe(PROMPT_SCIENCE.trim())
      for (const fragment of SystemPrompt.DESKTOP_ONLY_SCIENCE) expect(PROMPT_SCIENCE).toContain(fragment)
      const names2 = (await Skill.catalog([])).allowed.map((skill) => skill.name)
      expect(names2).toEqual(expect.arrayContaining(["web-browsing", "visual-engine"]))
      const index = (await SystemPrompt.coreSkills([]))!
      expect(index).toContain(
        "visual-engine before showing something in a live visual, web-browsing before using a website",
      )
      process.env.OPENSCIENCE_DESKTOP_VISUAL_MODE = "web"
      const webSkills = (await Skill.catalog([])).allowed.map((skill) => skill.name)
      expect(webSkills).toContain("web-browsing")
      expect(webSkills).not.toContain("visual-engine")
      expect(await SystemPrompt.coreSkills([])).toContain("web-browsing before using a website")
      expect(await SystemPrompt.coreSkills([])).not.toContain("visual-engine")
      expect(SystemPrompt.science()).toContain("web-browsing")
      expect(SystemPrompt.science()).not.toContain("visual-engine")
    },
  })
})
