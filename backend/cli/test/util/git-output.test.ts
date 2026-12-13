import { expect, test } from "bun:test"
import { GitOutput } from "../../src/util/git-output"
import { tmpdir } from "../fixture/fixture"

test("git never inherits the desktop shell's control-plane variables", async () => {
  await using tmp = await tmpdir({ git: true })
  const saved = process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN
  process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = "ef".repeat(32)
  process.env.OPENSCIENCE_GIT_OUTPUT_PROBE = "kept"
  try {
    // A project command git runs (an alias here; core.fsmonitor or a hook in a real project) sees the environment.
    const args = ["-c", "alias.showenv=!env", "showenv"]
    const seen = (await GitOutput.text(args, tmp.path)) ?? ""
    expect(seen).toContain("OPENSCIENCE_GIT_OUTPUT_PROBE=kept")
    expect(seen).not.toContain("OPENSCIENCE_DESKTOP_VISUAL_TOKEN")
    expect(GitOutput.textSync(args, tmp.path) ?? "").not.toContain("OPENSCIENCE_DESKTOP_VISUAL_TOKEN")
  } finally {
    if (saved === undefined) delete process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN
    else process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = saved
    delete process.env.OPENSCIENCE_GIT_OUTPUT_PROBE
  }
})
