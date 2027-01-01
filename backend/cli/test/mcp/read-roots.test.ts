import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { MCP } from "../../src/mcp"
import { tmpdir } from "../fixture/fixture"

const installed = async (folder: string, name: string) => {
  await fs.mkdir(path.join(folder, name), { recursive: true })
  await fs.writeFile(path.join(folder, name, "package.json"), JSON.stringify({ name }))
  await fs.writeFile(path.join(folder, name, "index.js"), "")
  return path.join(folder, name)
}

test("an installed connector may read the packages that npm put beside it", async () => {
  await using tmp = await tmpdir()
  const modules = path.join(tmp.path, "tools", "node_modules")
  const plain = await installed(modules, "connector")
  const scoped = await installed(modules, path.join("@scope", "connector"))

  for (const connector of [plain, scoped]) {
    // A Windows path in a config file often has forward slashes.
    const program = path.join(connector, "index.js").replaceAll(path.sep, "/")
    const roots = MCP.localReadRoots([program], tmp.path)
    expect(roots).toContain(connector)
    expect(roots).toContain(modules)
    // Only the packages: the folder around them can hold anything.
    expect(roots).not.toContain(path.dirname(modules))
  }
})

test("a package linked beside a connector does not open the project that it points to", async () => {
  await using tmp = await tmpdir()
  const modules = path.join(tmp.path, "tools", "node_modules")
  const connector = await installed(modules, "connector")
  const other = await installed(path.join(tmp.path, "private"), "other-project")
  await fs.symlink(other, path.join(modules, "other-project"), process.platform === "win32" ? "junction" : "dir")

  const roots = MCP.localReadRoots([path.join(connector, "index.js")], tmp.path)
  expect(roots).toContain(modules)
  expect(roots).not.toContain(other)
})

test("a connector outside an install folder reads only its own package", async () => {
  await using tmp = await tmpdir()
  const connector = await installed(tmp.path, "connector")
  const project = path.join(tmp.path, "project")
  expect(MCP.localReadRoots([path.join(connector, "index.js")], project)).toEqual([project, connector])
})

test("a connector started by its own program reads the packages installed beside it", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const modules = path.join(tmp.path, "tools", "node_modules")
  const program = path.join(await installed(modules, "connector"), "index.js")
  await fs.mkdir(path.join(modules, ".bin"))
  const link = path.join(modules, ".bin", "connector")
  // Windows has a script there, not a link.
  if (process.platform === "win32") await fs.writeFile(link, "")
  else await fs.symlink(path.join("..", "connector", "index.js"), link)

  for (const command of [link, program]) {
    expect(MCP.localReadRoots([], project, command)).toEqual([project, modules])
  }

  // As an argument, such as `node <link>`, it opens the same packages and not the
  // folder where they were installed, which can hold anything.
  // That also applies to a folder above it that has a package.json.
  for (const around of [tmp.path, path.dirname(modules)]) {
    await fs.writeFile(path.join(around, "package.json"), "{}")
    for (const argument of [link, program]) {
      const roots = MCP.localReadRoots([argument], project)
      expect(roots).toContain(modules)
      expect(roots).not.toContain(path.dirname(modules))
      expect(roots).not.toContain(tmp.path)
    }
  }
})

test("a connector linked to its source folder reads that package and its own packages", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const modules = path.join(tmp.path, "tools", "node_modules")
  const source = await installed(path.join(tmp.path, "source"), "connector")
  const needed = await installed(path.join(source, "node_modules"), "needed")
  await fs.mkdir(modules, { recursive: true })
  await fs.writeFile(path.join(path.dirname(modules), "package.json"), "{}")
  await fs.symlink(source, path.join(modules, "connector"), process.platform === "win32" ? "junction" : "dir")

  const roots = MCP.localReadRoots([path.join(modules, "connector", "index.js")], project)
  expect(roots).toEqual([project, modules, source, path.dirname(needed), needed])
})

test("a program outside an install folder opens no more folders", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const program = path.join(await installed(tmp.path, "connector"), "index.js")
  expect(MCP.localReadRoots([], project, program)).toEqual([project])
  expect(MCP.localReadRoots([], project, path.join(tmp.path, "missing"))).toEqual([project])
  expect(MCP.localReadRoots([], project, "no-such-program-here")).toEqual([project])
})
