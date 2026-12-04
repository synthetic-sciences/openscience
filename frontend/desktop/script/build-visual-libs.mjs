// Builds the offline library bundle that visual pages load from
// /_openscience/lib/<file>. Copies pinned npm packages out of node_modules
// (never fetches), then writes manifest.json with every file's version and
// sha256. Usage:
//   node script/build-visual-libs.mjs [outDir] [--if-missing]
// outDir defaults to src/visual/lib/.
import { createHash } from "node:crypto"
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const desktop = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(new URL("../package.json", import.meta.url))

// [package, file inside the package, name in the bundle]
const FILES = [
  ["molstar", "build/viewer/molstar.js", "molstar.js"],
  ["molstar", "build/viewer/molstar.css", "molstar.css"],
  ["plotly.js-dist-min", "plotly.min.js", "plotly.min.js"],
  ["mermaid", "dist/mermaid.min.js", "mermaid.min.js"],
  ["d3", "dist/d3.min.js", "d3.min.js"],
  ["three", "build/three.module.js", "three.module.js"],
  // three.module.js imports it by relative path.
  ["three", "build/three.core.js", "three.core.js"],
  ["katex", "dist/katex.min.js", "katex.min.js"],
  ["katex", "dist/katex.min.css", "katex.min.css"],
]
// Directories copied whole, keeping the relative layout the CSS expects.
const DIRS = [["katex", "dist/fonts", "fonts"]]
// The licence texts that go with the copies (MIT and ISC ask for them), and
// mermaid's notice for the Pele code its bundled build includes.
const LICENSES = [
  ["molstar", "LICENSE", "licenses/molstar-LICENSE"],
  ["plotly.js-dist-min", "LICENSE", "licenses/plotly.js-LICENSE"],
  ["mermaid", "LICENSE", "licenses/mermaid-LICENSE"],
  ["mermaid", "THIRD_PARTY_NOTICES", "licenses/mermaid-THIRD_PARTY_NOTICES"],
  ["d3", "LICENSE", "licenses/d3-LICENSE"],
  ["three", "LICENSE", "licenses/three-LICENSE"],
  ["katex", "LICENSE", "licenses/katex-LICENSE"],
]

const args = process.argv.slice(2)
const ifMissing = args.includes("--if-missing")
const outDir = path.resolve(args.find((a) => !a.startsWith("--")) ?? path.join(desktop, "src/visual/lib"))

const exists = (file) =>
  stat(file).then(
    () => true,
    () => false,
  )

async function packageRoot(name) {
  let dir
  try {
    dir = path.dirname(require.resolve(`${name}/package.json`))
  } catch {
    // Some packages do not export package.json; walk up from the entry point.
    let from = path.dirname(require.resolve(name))
    while (!(await exists(path.join(from, "package.json")))) {
      const up = path.dirname(from)
      if (up === from) throw new Error(`Cannot find the package ${name}; run bun install first`)
      from = up
    }
    dir = from
  }
  const meta = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"))
  if (meta.name !== name) throw new Error(`Expected package ${name} at ${dir}, found ${meta.name}`)
  return { dir, version: meta.version }
}

async function walk(dir, prefix = "") {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await walk(path.join(dir, entry.name), rel)))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

// A lib/ built before the licence files were added has a manifest but no licenses/: rebuild it.
if (ifMissing && (await exists(path.join(outDir, "manifest.json"))) && (await exists(path.join(outDir, "licenses"))))
  process.exit(0)

const versions = new Map()
const version = async (name) => {
  if (!versions.has(name)) versions.set(name, packageRoot(name))
  return versions.get(name)
}

// Build beside the target and swap, so a failure never leaves a half bundle.
const staging = `${outDir}.building-${process.pid}`
await rm(staging, { recursive: true, force: true })
await mkdir(staging, { recursive: true })
const owner = new Map()
try {
  for (const [name, from, to] of [...FILES, ...LICENSES]) {
    const pkg = await version(name)
    const source = path.join(pkg.dir, from)
    if (!(await exists(source))) throw new Error(`${name}@${pkg.version} does not ship ${from}`)
    await mkdir(path.dirname(path.join(staging, to)), { recursive: true })
    await cp(source, path.join(staging, to))
    owner.set(to, pkg.version)
  }
  for (const [name, from, to] of DIRS) {
    const pkg = await version(name)
    const source = path.join(pkg.dir, from)
    if (!(await exists(source))) throw new Error(`${name}@${pkg.version} does not ship ${from}/`)
    await cp(source, path.join(staging, to), { recursive: true })
    for (const file of await walk(path.join(staging, to), to)) owner.set(file, pkg.version)
  }
  const manifest = {}
  for (const file of [...owner.keys()].sort()) {
    const bytes = await readFile(path.join(staging, file))
    manifest[file] = { version: owner.get(file), sha256: createHash("sha256").update(bytes).digest("hex") }
  }
  await writeFile(path.join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  await rm(outDir, { recursive: true, force: true })
  await mkdir(path.dirname(outDir), { recursive: true })
  await cp(staging, outDir, { recursive: true })
} finally {
  await rm(staging, { recursive: true, force: true })
}
console.log(`Visual libraries written to ${outDir}`)
