import { expect, test } from "bun:test"
import path from "path"
import { Instance } from "../../src/project/instance"
import { ProjectTrust } from "../../src/project/trust"
import { SystemPrompt } from "../../src/session/system"
import { Skill } from "../../src/skill"
import { tmpdir } from "../fixture/fixture"

const dir = path.join(import.meta.dir, "..", "..", "skills", "core", "web-browsing")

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
