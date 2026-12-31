import { expect, test } from "bun:test"
import { cp } from "node:fs/promises"
import path from "node:path"
import { NativeTex } from "../../src/file/native-tex"
import { Sandbox } from "../../src/sandbox/sandbox"
import { PublicationFile } from "../../src/file/publication"
import { Instance } from "../../src/project/instance"
import { tmpdir, trustProject } from "../fixture/fixture"

test("reports the included source file and line from a TeX compiler diagnostic", () => {
  const root = path.resolve("paper")
  expect(
    NativeTex.diagnostic("./chapter.tex:12: Undefined control sequence.", path.join(root, "main.tex"), root),
  ).toEqual({
    message: "Undefined control sequence.",
    path: path.join(root, "chapter.tex"),
    line: 12,
  })
})

test.skipIf(process.platform !== "win32")("Windows says that paper builds do not work there", () => {
  if (Sandbox.backend() === "mxc") expect(NativeTex.unavailable()).toContain("Windows sandbox")
  else expect(NativeTex.unavailable()).toBeTruthy()
})

test.skipIf(Boolean(NativeTex.unavailable()))(
  "builds a multi-file native paper, rebuilds edits, and preserves the previous PDF after a source error",
  async () => {
    await using project = await tmpdir({ git: true })
    const paper = path.join(project.path, "paper")
    await cp(path.join(import.meta.dir, "../fixture/paper"), paper, { recursive: true })
    await Instance.provide({
      directory: project.path,
      fn: async () => {
        await trustProject()
        try {
          const build = () => PublicationFile.render(project.path, { path: "paper/main.tex", format: "pdf" })
          const first = await build()
          const original = await Bun.file(path.join(project.path, first.path)).bytes()
          expect(new TextDecoder().decode(original.slice(0, 5))).toBe("%PDF-")
          await Bun.write(path.join(paper, "chapter.tex"), "Second and revised draft.")
          const second = await build()
          const result = Bun.file(path.join(project.path, second.path))
          const compiled = await result.bytes()
          expect(compiled).not.toEqual(original)
          if (Bun.which("pdftotext")) {
            const text = Bun.spawnSync(["pdftotext", result.name!, "-"]).stdout.toString()
            expect(text).toContain("Second and revised draft")
            expect(text.toLowerCase()).toContain("a sample paper")
          }
          await Bun.write(path.join(paper, "chapter.tex"), "Introduction.\n" + String.raw`\undefinedPaperCommand`)
          await expect(build()).rejects.toMatchObject({
            diagnostic: { path: path.join(paper, "chapter.tex"), line: 2 },
          })
          expect(await result.bytes()).toEqual(compiled)
        } finally {
          await Instance.dispose()
        }
      },
    })
  },
  60000,
)
