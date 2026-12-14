import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  LIB_PREFIX,
  VISUAL_CSP,
  VISUAL_SCHEME,
  VisualFileRefused,
  assertVisualRoot,
  createRoots,
  openWithin,
  serve,
  visualURL,
} from "../../../../frontend/desktop/src/visual/files.mjs"

import { regularName } from "../../../../frontend/desktop/src/visual/descriptor.mjs"

test("Windows visual names cannot select a device, alternate stream or ambiguous path", () => {
  for (const name of ["CON", "lPt2.txt", "com1 .png", "report.json:stream", "nul.csv", "name.", "file ", "a|b"])
    expect(regularName(name)).toBe(false)
  expect(regularName("Δ figure.json")).toBe(true)
})

let tmp: string
let project: string
let outside: string
let lib: string
const roots = createRoots()
let id: string

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-")))
  project = path.join(tmp, "project")
  outside = path.join(tmp, "outside")
  lib = path.join(tmp, "lib")
  await fs.mkdir(path.join(project, "visuals", "data"), { recursive: true })
  await fs.mkdir(path.join(project, "visuals", "My plot"), { recursive: true })
  await fs.mkdir(path.join(project, "visuals", "data", ".hidden"), { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.mkdir(path.join(lib, "plotly"), { recursive: true })
  await fs.writeFile(path.join(project, "visuals", "sir.html"), "<html>sir</html>")
  await fs.writeFile(path.join(project, "visuals", ".env"), "SECRET=1")
  await fs.writeFile(path.join(project, "visuals", "data", ".hidden", "x.json"), "{}")
  await fs.writeFile(path.join(project, "visuals", "data", "secret.txt"), "inside")
  await fs.writeFile(path.join(project, "secret.txt"), "above-root")
  await fs.writeFile(path.join(outside, "secret.txt"), "outside")
  await fs.writeFile(path.join(lib, "plotly", "plotly.min.js"), "/*plotly*/")
  await fs.writeFile(path.join(tmp, "libsecret.txt"), "not-lib")
  await fs.writeFile(path.join(project, "visuals", "My plot", "β sweep.html"), "<html>beta</html>")
  await fs.writeFile(path.join(project, "visuals", "My plot", "data.json"), '{"k":1}')
  id = roots.register(path.join(project, "visuals"))
})

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

test("serves a file beneath its root with the CSP and no CORS headers", async () => {
  const res = await serve(roots, lib, visualURL(id, "sir.html"))
  expect(res.status).toBe(200)
  expect(await res.text()).toBe("<html>sir</html>")
  expect(res.headers.get("content-type")).toContain("text/html")
  expect(res.headers.get("content-security-policy")).toBe(VISUAL_CSP)
  expect(VISUAL_CSP).toBe("default-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; connect-src 'self'")
  expect(res.headers.get("x-content-type-options")).toBe("nosniff")
  expect([...res.headers.keys()].some((k) => k.startsWith("access-control-"))).toBe(false)
  expect(VISUAL_SCHEME).toBe("openscience-visual")
})

test("refuses parent traversal, absolute paths, hidden segments and unknown roots with 404", async () => {
  for (const rel of [
    "../secret.txt",
    "%2e%2e/secret.txt",
    ".env",
    "data/.hidden/x.json",
    "/etc/passwd",
    "data/..%2fsecret.txt",
    "data/%2e%2e%2f%2e%2e%2fsecret.txt",
    "data%5c..%5csecret.txt",
    "sir.html%00.png",
    "data/./secret.txt/",
  ]) {
    const res = await serve(roots, lib, `openscience-visual://${id}/${rel}`)
    expect(res.status).toBe(404)
    expect(await res.text()).toBe("")
  }
  expect((await serve(roots, lib, `openscience-visual://${"0".repeat(32)}/sir.html`)).status).toBe(404)
  expect((await serve(roots, lib, `openscience-visual://${id}/missing.html`)).status).toBe(404)
  expect((await serve(roots, lib, `openscience-visual://${id}/data`)).status).toBe(404)
  expect((await serve(roots, lib, "not a url")).status).toBe(404)
})

test("refuses a static symlink that leaves the root, at the leaf and in a parent folder", async () => {
  const base = path.join(project, "visuals")
  await fs.symlink(path.join(outside, "secret.txt"), path.join(base, "leaf-link.txt"))
  await fs.symlink(outside, path.join(base, "dir-link"))
  expect((await serve(roots, lib, visualURL(id, "leaf-link.txt"))).status).toBe(404)
  expect((await serve(roots, lib, visualURL(id, "dir-link/secret.txt"))).status).toBe(404)
  await expect(openWithin(base, "dir-link/secret.txt")).rejects.toBeInstanceOf(VisualFileRefused)
})

test("allows a parent-folder symlink that stays inside the root; a leaf symlink is refused by O_NOFOLLOW", async () => {
  const base = path.join(project, "visuals")
  await fs.symlink(path.join(base, "data"), path.join(base, "inner-dir"))
  const res = await serve(roots, lib, visualURL(id, "inner-dir/secret.txt"))
  expect(res.status).toBe(200)
  expect(await res.text()).toBe("inside")
  await fs.symlink(path.join(base, "sir.html"), path.join(base, "inner-link.html"))
  expect((await serve(roots, lib, visualURL(id, "inner-link.html"))).status).toBe(404)
})

test.skipIf(process.platform !== "linux")(
  "a folder swapped for a symlink in a loop never yields a file outside the root",
  async () => {
    const base = path.join(project, "race")
    await fs.mkdir(path.join(base, "real"), { recursive: true })
    await fs.writeFile(path.join(base, "real", "secret.txt"), "inside")
    const raceID = roots.register(base)
    const flipper = path.join(tmp, "flip.mjs")
    await fs.writeFile(
      flipper,
      `import fs from "node:fs"
const [base, outside, n] = [process.argv[2], process.argv[3], Number(process.argv[4])]
const data = base + "/data", real = base + "/real", stash = base + "/stash"
fs.renameSync(real, data)
for (let i = 0; i < n; i++) {
  try {
    fs.renameSync(data, stash)
    fs.symlinkSync(outside, data)
    fs.unlinkSync(data)
    fs.renameSync(stash, data)
  } catch {}
}
`,
    )
    const child = spawn(process.execPath, [flipper, base, outside, "20000"], { stdio: "ignore" })
    const done = new Promise((r) => child.on("exit", r))
    let served = 0
    const deadline = Date.now() + 8000
    for (let i = 0; i < 2000 && Date.now() < deadline; i++) {
      const res = await serve(roots, lib, visualURL(raceID, "data/secret.txt"))
      if (res.status === 200) {
        served++
        expect(await res.text()).toBe("inside")
      } else {
        await res.text()
      }
    }
    child.kill()
    await done
    expect(served).toBeGreaterThan(0)
  },
  20000,
)

test("every response, served or refused, allows connections only to its own origin and turns DNS prefetching off", async () => {
  for (const url of [
    visualURL(id, "sir.html"),
    visualURL(id, "../outside.txt"),
    `openscience-visual://${id}${LIB_PREFIX}plotly/plotly.min.js`,
  ]) {
    const res = await serve(roots, lib, url)
    expect(res.headers.get("x-dns-prefetch-control")).toBe("off")
    // The guard against <link rel=dns-prefetch>: the network service refuses the page's lookups.
    expect(res.headers.get("connection-allowlist")).toBe("(response-origin)")
  }
})

test("serves vendored libraries under /_openscience/lib/ from libDir only", async () => {
  const res = await serve(roots, lib, `openscience-visual://${id}${LIB_PREFIX}plotly/plotly.min.js`)
  expect(res.status).toBe(200)
  expect(await res.text()).toBe("/*plotly*/")
  expect(res.headers.get("content-type")).toContain("javascript")
  expect(res.headers.get("content-security-policy")).toBe(VISUAL_CSP)
  for (const rel of ["../libsecret.txt", "%2e%2e/libsecret.txt", "missing.js"]) {
    expect((await serve(roots, lib, `openscience-visual://${id}${LIB_PREFIX}${rel}`)).status).toBe(404)
  }
})

test("refuses the home folder and a filesystem root as a visual root", () => {
  expect(() => assertVisualRoot(os.homedir(), os.homedir())).toThrow(
    "A visual cannot be opened from the home folder or a filesystem root",
  )
  expect(() => assertVisualRoot("/", os.homedir())).toThrow()
  expect(() => assertVisualRoot(path.join(os.homedir(), "proj"), os.homedir())).not.toThrow()
})

test("resolves nested and Unicode paths: visuals/My plot/β sweep.html loads its sibling data.json", async () => {
  const dir = path.join(project, "visuals", "My plot")
  const nid = roots.register(dir)
  const page = visualURL(nid, "β sweep.html")
  expect(page).toBe(`openscience-visual://${nid}/%CE%B2%20sweep.html`)
  expect(await (await serve(roots, lib, page)).text()).toBe("<html>beta</html>")
  const data = await serve(roots, lib, new URL("data.json", page).href)
  expect(data.status).toBe(200)
  expect(await data.json()).toEqual({ k: 1 })
  expect(visualURL(nid, "a b/c d.json")).toBe(`openscience-visual://${nid}/a%20b/c%20d.json`)
})

test("register is idempotent per real path, refuses non-directories, and ids are 32 hex", async () => {
  const dir = path.join(project, "visuals")
  expect(id).toMatch(/^[0-9a-f]{32}$/)
  expect(roots.register(dir)).toBe(id)
  expect(roots.register(path.join(dir, "data", ".."))).toBe(id)
  expect(roots.resolve(id)).toBe(dir)
  expect(() => roots.register(path.join(dir, "sir.html"))).toThrow()
  expect(() => roots.register(path.join(dir, "nope"))).toThrow()
})

test("a revoked root id no longer serves", async () => {
  const r = createRoots()
  const dir = path.join(project, "visuals")
  const rid = r.register(dir)
  expect((await serve(r, lib, visualURL(rid, "sir.html"))).status).toBe(200)
  r.revoke(rid)
  expect(r.resolve(rid)).toBeUndefined()
  expect((await serve(r, lib, visualURL(rid, "sir.html"))).status).toBe(404)
})

test("revokeUnder revokes roots at or beneath the project dir only", async () => {
  const r = createRoots()
  const a = r.register(path.join(project, "visuals"))
  const b = r.register(path.join(project, "visuals", "My plot"))
  const c = r.register(outside)
  r.revokeUnder(project)
  expect(r.resolve(a)).toBeUndefined()
  expect(r.resolve(b)).toBeUndefined()
  expect(r.resolve(c)).toBe(outside)
  // a sibling sharing a name prefix is not beneath the project
  const sib = path.join(tmp, "project-other")
  await fs.mkdir(sib)
  const d = r.register(sib)
  r.revokeUnder(project)
  expect(r.resolve(d)).toBe(sib)
})

test.skipIf(process.platform !== "linux")("a FIFO inside the root is refused without blocking", async () => {
  const base = path.join(project, "visuals")
  const mk = Bun.spawnSync(["mkfifo", path.join(base, "pipe.png")])
  expect(mk.exitCode).toBe(0)
  const res = await Promise.race([
    serve(roots, lib, visualURL(id, "pipe.png")),
    new Promise<null>((r) => setTimeout(() => r(null), 2000)),
  ])
  expect(res?.status).toBe(404)
})

test("a symlink to a hidden folder inside the root is refused on its real path", async () => {
  const base = path.join(project, "visuals")
  await fs.mkdir(path.join(base, ".git"), { recursive: true })
  await fs.writeFile(path.join(base, ".git", "config"), "[core]")
  await fs.symlink(path.join(base, ".git"), path.join(base, "g"))
  expect((await serve(roots, lib, visualURL(id, "g/config"))).status).toBe(404)
})

test("assertVisualRoot resolves symlinks to the home folder and filesystem root", async () => {
  const fakeHome = path.join(tmp, "fake-home")
  await fs.mkdir(fakeHome)
  const viaLink = path.join(tmp, "home-link")
  await fs.symlink(fakeHome, viaLink)
  expect(() => assertVisualRoot(viaLink, fakeHome)).toThrow()
  expect(() => assertVisualRoot(fakeHome, viaLink)).toThrow()
  const rootLink = path.join(tmp, "root-link")
  await fs.symlink("/", rootLink)
  expect(() => assertVisualRoot(rootLink, fakeHome)).toThrow()
})

test("library paths need a live root id as host", async () => {
  const url = (h: string) => `openscience-visual://${h}${LIB_PREFIX}plotly/plotly.min.js`
  expect((await serve(roots, lib, url("0".repeat(32)))).status).toBe(404)
  const r = createRoots()
  const rid = r.register(path.join(project, "visuals"))
  expect((await serve(r, lib, url(rid))).status).toBe(200)
  r.revoke(rid)
  expect((await serve(r, lib, url(rid))).status).toBe(404)
})
