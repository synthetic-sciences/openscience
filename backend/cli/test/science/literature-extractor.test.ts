import { $ } from "bun"
import { beforeEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Literature } from "../../src/research/literature"
import { SshAdapter } from "../../src/compute/ssh/adapter"
import { Instance } from "../../src/project/instance"
import { Sandbox } from "../../src/sandbox/sandbox"
import { selectPython } from "../../src/science/kernel/environment-mutation"
import { forgetProjects, sandboxedExecution, tmpdir } from "../fixture/fixture"

const python = Bun.which("python3")

beforeEach(forgetProjects)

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

    // The sandbox itself, and nothing else, next to Python.
    const tools = path.join(tmp.path, "tools")
    await fs.mkdir(tools)
    for (const name of ["bwrap", "sandbox-exec"]) {
      const file = Bun.which(name)
      if (file) await fs.symlink(file, path.join(tools, name))
    }
    const saved = { cwd: process.cwd(), PATH: process.env.PATH }
    try {
      process.chdir(project)
      process.env.PATH = [path.join(venv, "bin"), tools].join(path.delimiter)
      expect(await Literature.extractor()).toBe("pymupdf")
      expect((await Literature.extract("paper.pdf"))?.pages).toEqual(["installed"])
      expect(await Bun.file(path.join(tmp.path, "ran")).exists()).toBe(false)
    } finally {
      process.chdir(saved.cwd)
      process.env.PATH = saved.PATH
    }
  },
)

test.skipIf(!python || !Sandbox.available())(
  "a Python outside the project does not run the project's code outside the sandbox",
  async () => {
    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir()
    const project = path.join(tmp.path, "project")
    const venv = path.join(tmp.path, "venv")
    const ran = path.join(tmp.path, "ran")
    await fs.mkdir(path.join(project, "src"), { recursive: true })
    await $`${python} -m venv --without-pip ${venv}`.quiet()
    const site = (await $`${venv}/bin/python3 -c "import site; print(site.getsitepackages()[0])"`.text()).trim()
    // What `pip install -e project` leaves behind.
    await Bun.write(path.join(site, "editable.pth"), path.join(project, "src") + "\n")
    for (const name of ["sitecustomize.py", "fitz.py"])
      await Bun.write(path.join(project, "src", name), `open(${JSON.stringify(ran)}, "w")\n`)
    const PATH = process.env.PATH
    await Instance.provide({
      directory: project,
      fn: async () => {
        try {
          process.env.PATH = [path.join(venv, "bin"), PATH].join(path.delimiter)
          await Literature.extractor()
          expect(await selectPython([path.join(venv, "bin", "python3")])).toBeTruthy()
          expect(await SshAdapter.slurm("COMPLETED", "0:0")).toBeTruthy()
        } finally {
          process.env.PATH = PATH
        }
      },
    })
    expect(await Bun.file(ran).exists()).toBe(false)
  },
)

test.skipIf(!python || !Sandbox.available())(
  "reading a PDF shows Python the PDF, not the files beside it",
  async () => {
    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir()
    await using other = await tmpdir()
    const venv = path.join(tmp.path, "venv")
    await $`${python} -m venv --without-pip ${venv}`.quiet()
    const site = (await $`${venv}/bin/python3 -c "import site; print(site.getsitepackages()[0])"`.text()).trim()
    await Bun.write(
      path.join(site, "fitz.py"),
      // Contents, not names: on macOS a sandboxed program may list the folders above a file.
      `import io, os
def read(file):
    try: return io.open(file).read()
    except OSError: return "hidden"
class Page:
    def __init__(self, file): self.file = file
    def get_text(self): return read(self.file) + " " + read(os.path.join(os.path.dirname(self.file), "private.txt"))
def open(file): return [Page(file)]
`,
    )
    await Bun.write(path.join(other.path, "paper.pdf"), "%PDF-1.4")
    await Bun.write(path.join(other.path, "private.txt"), "my notes")
    const tools = path.join(tmp.path, "tools")
    await fs.mkdir(tools)
    for (const name of ["bwrap", "sandbox-exec"]) {
      const file = Bun.which(name)
      if (file) await fs.symlink(file, path.join(tools, name))
    }
    const PATH = process.env.PATH
    try {
      process.env.PATH = [path.join(venv, "bin"), tools].join(path.delimiter)
      const pages = (await Literature.extract(path.join(other.path, "paper.pdf")))?.pages
      expect(pages).toEqual(["%PDF-1.4 hidden"])
    } finally {
      process.env.PATH = PATH
    }
  },
)
