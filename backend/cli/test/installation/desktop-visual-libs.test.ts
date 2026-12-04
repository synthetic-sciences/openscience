import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { unpackedPath } from "../../../../frontend/desktop/src/visual/files.mjs"

const root = new URL("../../../../", import.meta.url)
const script = fileURLToPath(new URL("frontend/desktop/script/build-visual-libs.mjs", root))
let tmp: string
let out: string

async function files(dir: string, prefix = ""): Promise<string[]> {
  const found: string[] = []
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...(await files(dir, rel)))
    else found.push(rel)
  }
  return found.sort()
}

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-libs-")))
  out = path.join(tmp, "lib")
  const run = spawnSync("node", [script, out], { encoding: "utf8" })
  if (run.status !== 0) throw new Error(`build-visual-libs failed: ${run.stderr}${run.stdout}`)
}, 60_000)

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

test("the bundle manifest lists every served file with its version and hash, and hashes match", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8"))
  const served = (await files(out)).filter((file) => file !== "manifest.json")
  expect(Object.keys(manifest)).toEqual(served)
  expect(Object.keys(manifest)).toEqual([...Object.keys(manifest)].sort())
  for (const name of [
    "molstar.js",
    "molstar.css",
    "plotly.min.js",
    "mermaid.min.js",
    "d3.min.js",
    "three.module.js",
    "three.core.js",
    "katex.min.js",
    "katex.min.css",
  ])
    expect(served).toContain(name)
  expect(served.filter((file) => file.startsWith("fonts/")).length).toBeGreaterThan(0)
  // The licence texts go with the copies, mermaid's third-party notice included.
  for (const name of ["molstar", "plotly.js", "mermaid", "d3", "three", "katex"])
    expect(served).toContain(`licenses/${name}-LICENSE`)
  expect(served).toContain("licenses/mermaid-THIRD_PARTY_NOTICES")
  expect(await fs.readFile(path.join(out, "licenses/mermaid-THIRD_PARTY_NOTICES"), "utf8")).toContain("Pele")
  for (const [file, entry] of Object.entries<{ version: string; sha256: string }>(manifest)) {
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/)
    const bytes = await fs.readFile(path.join(out, file))
    expect(bytes.length).toBeGreaterThan(0)
    expect(entry.sha256).toBe(createHash("sha256").update(bytes).digest("hex"))
  }
})

test("every font the KaTeX stylesheet names is in the bundle at the relative path it uses", async () => {
  const css = await fs.readFile(path.join(out, "katex.min.css"), "utf8")
  const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1].replace(/["']/g, ""))
  expect(urls.length).toBeGreaterThan(0)
  for (const url of urls) {
    expect(url.startsWith("fonts/")).toBe(true)
    await fs.access(path.join(out, url))
  }
})

test("the script is deterministic and fails loudly when a package is missing", async () => {
  const again = path.join(tmp, "again")
  const run = spawnSync("node", [script, again], { encoding: "utf8" })
  expect(run.status).toBe(0)
  expect(await fs.readFile(path.join(again, "manifest.json"), "utf8")).toBe(
    await fs.readFile(path.join(out, "manifest.json"), "utf8"),
  )
  // Resolution starts from the script's package.json, so a copy outside the repo finds nothing.
  const lone = path.join(tmp, "lone")
  await fs.mkdir(path.join(lone, "script"), { recursive: true })
  await fs.copyFile(script, path.join(lone, "script/build-visual-libs.mjs"))
  await fs.writeFile(path.join(lone, "package.json"), "{}")
  const missing = spawnSync("node", [path.join(lone, "script/build-visual-libs.mjs"), path.join(lone, "x")], {
    encoding: "utf8",
  })
  expect(missing.status).not.toBe(0)
  await expect(fs.access(path.join(lone, "x"))).rejects.toThrow()
})

test("packaging ships the folder unpacked and the app reads it from the unpacked path", async () => {
  const builder = await Bun.file(new URL("frontend/desktop/electron-builder.mjs", root)).text()
  expect(builder).toContain('"src/visual/lib/**/*"')
  expect(builder).toMatch(/asarUnpack:\s*\[\s*"src\/visual\/lib\/\*\*"\s*\]/)
  const main = await Bun.file(new URL("frontend/desktop/src/main.mjs", root)).text()
  expect(main).toMatch(/libDir:\s*unpackedPath\(/)
  expect(unpackedPath("/opt/OpenScience/resources/app.asar/src/visual/lib/")).toBe(
    "/opt/OpenScience/resources/app.asar.unpacked/src/visual/lib/",
  )
  expect(unpackedPath("C:\\Program Files\\OpenScience\\resources\\app.asar\\src\\visual\\lib\\")).toBe(
    "C:\\Program Files\\OpenScience\\resources\\app.asar.unpacked\\src\\visual\\lib\\",
  )
  expect(unpackedPath("/home/me/openscience/frontend/desktop/src/visual/lib/")).toBe(
    "/home/me/openscience/frontend/desktop/src/visual/lib/",
  )
})

test("the packaged app carries LICENSE and NOTICE, and a local dist builds the libraries first", async () => {
  const text = await Bun.file(new URL("frontend/desktop/electron-builder.mjs", root)).text()
  expect(text).toMatch(/new URL\("\.\.\/\.\.\/NOTICE", import\.meta\.url\)\), to: "NOTICE"/)
  expect(text).toMatch(/new URL\("\.\.\/\.\.\/LICENSE", import\.meta\.url\)\), to: "LICENSE"/)
  await fs.access(fileURLToPath(new URL("NOTICE", root)))
  const pkg = JSON.parse(await Bun.file(new URL("frontend/desktop/package.json", root)).text())
  expect(pkg.scripts.predist).toBe("node script/build-visual-libs.mjs --if-missing")
})

test("every desktop packaging job builds the libraries before dist", async () => {
  for (const name of ["publish.yml", "desktop-backfill.yml"]) {
    const text = await Bun.file(new URL(`.github/workflows/${name}`, root)).text()
    const lines = text.split("\n")
    const dists = lines.flatMap((line, i) => (/frontend\/desktop dist|electron-builder -c/.test(line) ? [i] : []))
    expect(dists.length).toBeGreaterThan(0)
    const builds = lines.flatMap((line, i) => (line.includes("bun run --cwd frontend/desktop visual-libs") ? [i] : []))
    for (const dist of dists) {
      // The step that builds the installer must be preceded by a library step in the same job.
      const job = lines
        .slice(0, dist)
        .reverse()
        .findIndex((line) => /^  [a-z][\w-]*:\s*$/.test(line))
      const start = dist - job - 1
      expect(builds.some((b) => b > start && b < dist)).toBe(true)
    }
  }
})
