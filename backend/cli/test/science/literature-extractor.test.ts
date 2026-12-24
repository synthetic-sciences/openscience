import { $ } from "bun"
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Literature } from "../../src/research/literature"
import { tmpdir } from "../fixture/fixture"

const python = Bun.which("python3")

test.skipIf(!python || process.platform === "win32")(
  "the PDF reader does not load Python modules from the project",
  async () => {
    await using tmp = await tmpdir()
    const project = path.join(tmp.path, "project")
    const venv = path.join(tmp.path, "venv")
    await fs.mkdir(project)
    // Python is present and pdftotext is not. PyMuPDF is installed for the user, not in the project.
    await $`${python} -m venv --without-pip ${venv}`.quiet()
    const site = (await $`${venv}/bin/python3 -c "import site; print(site.getsitepackages()[0])"`.text()).trim()
    await Bun.write(
      path.join(site, "fitz.py"),
      "class Page:\n    def get_text(self): return 'installed'\ndef open(file): return [Page()]\n",
    )
    // A sandboxed command can write this file; the reader runs outside the sandbox.
    await Bun.write(path.join(project, "fitz.py"), `open(${JSON.stringify(path.join(tmp.path, "ran"))}, "w")\n`)
    await Bun.write(path.join(project, "paper.pdf"), "%PDF-1.4")

    const saved = { cwd: process.cwd(), PATH: process.env.PATH }
    try {
      process.chdir(project)
      process.env.PATH = path.join(venv, "bin")
      expect(await Literature.extractor()).toBe("pymupdf")
      expect((await Literature.extract("paper.pdf"))?.pages).toEqual(["installed"])
      expect(await Bun.file(path.join(tmp.path, "ran")).exists()).toBe(false)
    } finally {
      process.chdir(saved.cwd)
      process.env.PATH = saved.PATH
    }
  },
)
