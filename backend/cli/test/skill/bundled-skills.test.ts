import { test, expect } from "bun:test"
import path from "path"
import { ConfigMarkdown } from "../../src/config/markdown"
import { Skill } from "../../src/skill"

const Frontmatter = Skill.Info.pick({ name: true, description: true, category: true, tags: true, entry: true })
const root = path.join(import.meta.dir, "..", "..", "skills")
const files = await Array.fromAsync(new Bun.Glob("**/SKILL.md").scan({ cwd: root, absolute: true }))

test("every bundled skill with frontmatter parses and validates", async () => {
  expect(files.length).toBe(375)
  const broken = await Promise.all(
    files.map(async (file) => {
      const raw = await Bun.file(file).text()
      if (!raw.startsWith("---")) return path.relative(root, file)
      const parsed = await ConfigMarkdown.parse(file)
      return Frontmatter.safeParse(parsed.data).success ? undefined : path.relative(root, file)
    }),
  )
  expect(broken.filter(Boolean)).toEqual([])
})

test("Ray extras remain scalar dependency names", async () => {
  const train = await ConfigMarkdown.parse(path.join(root, "ml-training", "ray-train", "SKILL.md"))
  const data = await ConfigMarkdown.parse(path.join(root, "data-engineering", "ray-data", "SKILL.md"))
  expect(train.data.dependencies[0]).toBe("ray[train]")
  expect(data.data.dependencies[0]).toBe("ray[data]")
})

test("no bundled skill installs a name that its project does not own on PyPI", async () => {
  const names = [
    "lamindb-clinical",
    "lamindb-wetlab",
    "pennylane-azure",
    "fenics-dolfinx",
    "dssp",
    "neuropixels-analysis",
    "spykingcircus",
    "cosmic-cli",
    "flashinfer",
  ]
  const install = new RegExp(
    `(?:pip3?\\s+install|uv\\s+add)\\s[^\\n#]*?(?<![\\w-])(?:${names.join("|")})(?![\\w-])`,
    "i",
  )
  const text = await Array.fromAsync(new Bun.Glob("**/*.{md,py,sh}").scan({ cwd: root, absolute: true }))
  const found = await Promise.all(
    text.map(async (file) => (install.test(await Bun.file(file).text()) ? path.relative(root, file) : undefined)),
  )
  expect(found.filter(Boolean)).toEqual([])
})
