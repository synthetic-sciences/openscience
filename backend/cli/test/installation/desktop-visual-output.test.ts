import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  OFFLINE_LIMIT,
  collectOffline,
  exportStem,
  figureTargets,
  installOfflineShim,
  newFile,
  pngSize,
  webmDuration,
  webmLastTimestamp,
  withWebmDuration,
  writeFigure,
} from "../../../../frontend/desktop/src/visual/output.mjs"
import { recordVisual } from "../../../../frontend/desktop/src/visual/output.mjs"
import { MAX_RASTER, paperLayout, paperURL, rasterPlan } from "../../../../frontend/desktop/src/visual/figure.mjs"

let tmp: string
let project: string
let outside: string
let lib: string

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-output-")))
  project = path.join(tmp, "project")
  outside = path.join(tmp, "outside")
  lib = path.join(tmp, "lib")
  await fs.mkdir(path.join(project, "visuals", "plot", "data"), { recursive: true })
  await fs.mkdir(path.join(project, "visuals", "plot", ".hidden"), { recursive: true })
  await fs.mkdir(path.join(project, "visuals", "plot", "exports"), { recursive: true })
  await fs.mkdir(path.join(project, "visuals", "linked"), { recursive: true })
  await fs.mkdir(path.join(project, ".secret", "v"), { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.mkdir(path.join(lib, "plotly"), { recursive: true })
  await fs.writeFile(path.join(lib, "plotly", "plotly.min.js"), "window.Plotly = { v: 1 } /*</script>*/")
  await fs.writeFile(
    path.join(project, "visuals", "plot", "index.html"),
    `<!doctype html><html><head><title>Plot</title>
<script src="/_openscience/lib/plotly/plotly.min.js"></script>
<link rel="stylesheet" href="style.css">
</head><body><script src="app.js"></script></body></html>`,
  )
  await fs.writeFile(path.join(project, "visuals", "plot", "app.js"), "fetch('data/series.json')")
  await fs.writeFile(path.join(project, "visuals", "plot", "style.css"), "body { color: red }")
  await fs.writeFile(path.join(project, "visuals", "plot", "data", "series.json"), '{"y":[1,2,3]}')
  await fs.writeFile(path.join(project, "visuals", "plot", ".hidden", "key.txt"), "HIDDEN-SECRET")
  await fs.writeFile(path.join(project, "visuals", "plot", "exports", "old.webm"), "OLD-EXPORT")
  await fs.writeFile(path.join(outside, "secret.txt"), "OUTSIDE-SECRET")
  await fs.symlink(path.join(outside, "secret.txt"), path.join(project, "visuals", "plot", "data", "link.txt"))
  // The exports folder of this visual is a link out of the project.
  await fs.symlink(outside, path.join(project, "visuals", "linked", "exports"))
  // And this visual folder is itself a link out of the project.
  await fs.symlink(outside, path.join(project, "visuals", "away"))
})

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

// ---------------------------------------------------------------- newFile

test("newFile never overwrites: the second export is name-2", async () => {
  const dir = path.join(project, "visuals", "plot", "exports")
  const first = await newFile(dir, "plot", "webm", project)
  await first.writeFile("first")
  await first.close()
  const second = await newFile(dir, "plot", "webm", project)
  await second.writeFile("second")
  await second.close()
  expect(first.path).toBe(path.join(dir, "plot.webm"))
  expect(second.path).toBe(path.join(dir, "plot-2.webm"))
  expect(await fs.readFile(first.path, "utf8")).toBe("first")
  expect(await fs.readFile(second.path, "utf8")).toBe("second")
})

test("newFile creates the last folder of the path, under the root only", async () => {
  const dir = path.join(project, "figures")
  const handle = await newFile(dir, "fig", "pdf", project)
  await handle.close()
  expect(handle.path).toBe(path.join(project, "figures", "fig.pdf"))
  // A folder two levels down that does not exist is not made.
  await expect(newFile(path.join(project, "nope", "exports"), "x", "webm", project)).rejects.toThrow(/folder/)
})

test("newFile refuses an exports folder that is a symlink out of the root", async () => {
  await expect(newFile(path.join(project, "visuals", "linked", "exports"), "linked", "webm", project)).rejects.toThrow(
    /link|outside/,
  )
  await expect(newFile(path.join(project, "visuals", "away", "exports"), "away", "webm", project)).rejects.toThrow(
    /link|outside/,
  )
  expect((await fs.readdir(outside)).sort()).toEqual(["secret.txt"])
})

test("newFile refuses hidden segments, folders outside the root and odd names", async () => {
  await expect(newFile(path.join(project, ".secret", "v", "exports"), "v", "webm", project)).rejects.toThrow(/hidden/)
  await expect(newFile(path.join(project, "visuals", "plot", "exports"), ".env", "webm", project)).rejects.toThrow()
  await expect(newFile(path.join(project, "visuals", "plot", "exports"), "a/b", "webm", project)).rejects.toThrow()
  await expect(newFile(path.join(outside, "exports"), "x", "webm", project)).rejects.toThrow(/outside/)
  await expect(fs.access(path.join(project, ".secret", "v", "exports"))).rejects.toThrow()
})

test("newFile gives up after name-99", async () => {
  const dir = path.join(project, "visuals", "plot", "exports")
  await fs.writeFile(path.join(dir, "full.txt"), "")
  for (let i = 2; i <= 99; i++) await fs.writeFile(path.join(dir, `full-${i}.txt`), "")
  await expect(newFile(dir, "full", "txt", project)).rejects.toThrow(/99/)
})

test("a figure whose name already has a file in figures/ is refused and writes nothing", async () => {
  const dir = path.join(project, "figures")
  await fs.writeFile(path.join(dir, "sweep.pdf"), "EARLIER")
  const outputs = [
    { ext: "png", data: Buffer.from("png") },
    { ext: "svg", data: "<svg/>" },
  ]
  await expect(writeFigure(project, "sweep", outputs, { state: 1 })).rejects.toThrow(
    "figures/sweep.pdf already exists; choose another name for the figure",
  )
  expect((await fs.readdir(dir)).filter((name) => name.startsWith("sweep")).sort()).toEqual(["sweep.pdf"])
  expect(await fs.readFile(path.join(dir, "sweep.pdf"), "utf8")).toBe("EARLIER")
  // Any file of that name counts, whatever its extension (a TIFF converted from an earlier PNG).
  await fs.writeFile(path.join(dir, "other.tiff"), "")
  await expect(writeFigure(project, "other", outputs, {})).rejects.toThrow("figures/other.tiff already exists")
})

// ---------------------------------------------------------------- names

test("a figure is written under exactly the name the agent gave, which must be a valid one", async () => {
  expect(figureTargets("/p", "fig-1", ["pdf", "png"])).toEqual([
    "/p/figures/fig-1.pdf",
    "/p/figures/fig-1.png",
    "/p/figures/fig-1.state.json",
  ])
  // The backend allows these; a slug would change them, out of the approved figures/<name>.*.
  expect(figureTargets("/p", "fig-", ["svg"])).toEqual(["/p/figures/fig-.svg", "/p/figures/fig-.state.json"])
  expect(figureTargets("/p", "a--b", ["svg"])).toEqual(["/p/figures/a--b.svg", "/p/figures/a--b.state.json"])
  for (const name of ["../../etc/passwd", ".hidden", "A B/C", "", "-x", "Fig", "a".repeat(65)])
    expect(() => figureTargets("/p", name, ["svg"])).toThrow(/figure name/)
  expect(() => figureTargets("/p", "x", ["tiff"])).toThrow(/TIFF/)

  const outputs = [{ ext: "svg", data: "<svg/>" }]
  const written = await writeFigure(project, "fig-", outputs, {})
  expect(written.paths).toEqual(["figures/fig-.svg", "figures/fig-.state.json"])
  expect((await writeFigure(project, "a--b", outputs, {})).paths).toEqual([
    "figures/a--b.svg",
    "figures/a--b.state.json",
  ])
  expect(await fs.readFile(path.join(project, "figures", "a--b.svg"), "utf8")).toBe("<svg/>")
})

test("a figure write that the command stopped during is removed, and reported as cancelled", async () => {
  let stopped = false
  const outputs = [{ ext: "svg", data: "<svg/>" }]
  const writing = writeFigure(project, "late", outputs, {}, { stopped: () => stopped })
  stopped = true
  await expect(writing).rejects.toThrow("cancelled")
  expect((await fs.readdir(path.join(project, "figures"))).filter((n) => n.startsWith("late"))).toEqual([])
})

test("an export is named after its visual: the folder of an index.html, else the file", () => {
  expect(exportStem("/p/visuals/sir model/index.html")).toBe("sir-model")
  expect(exportStem("/p/visuals/β sweep.html")).toBe("sweep")
  expect(exportStem("/p/visuals/Plot.HTM")).toBe("plot")
  expect(exportStem("/p/visuals/...html")).toBe("visual")
})

// ---------------------------------------------------------------- offline

/** The page's first script, run against a fake window as the browser would run it. */
function runShim(html: string, window: any) {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]
  new Function("window", script)(window)
  return window
}

class FakeXHR {
  url?: string
  open(_method: string, url: string) {
    this.url = url
  }
}

test("the offline export answers fetch('data/series.json') from the inlined copy", async () => {
  const html = await collectOffline({ file: path.join(project, "visuals", "plot", "index.html"), libDir: lib })
  const network: string[] = []
  const window = runShim(html, {
    location: { href: "file:///home/me/exports/plot.html" },
    fetch: async (input: any) => {
      network.push(String(input))
      return new Response("from the network", { status: 404 })
    },
    XMLHttpRequest: FakeXHR,
  })
  for (const url of ["data/series.json", "./data/series.json", "file:///home/me/exports/data/series.json"]) {
    const response = await window.fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")
    expect(await response.json()).toEqual({ y: [1, 2, 3] })
  }
  expect(network).toEqual([])
  // Anything else still goes to the real fetch.
  await window.fetch("data/missing.json")
  expect(network).toEqual(["data/missing.json"])
  // XMLHttpRequest reads the same copy, as a data URL.
  const xhr = new window.XMLHttpRequest()
  xhr.open("GET", "data/series.json")
  expect(xhr.url).toBe(`data:application/json;base64,${Buffer.from('{"y":[1,2,3]}').toString("base64")}`)
})

test("the offline export inlines the libraries and the page's own scripts and styles, and nothing hidden or linked", async () => {
  const html = await collectOffline({ file: path.join(project, "visuals", "plot", "index.html"), libDir: lib })
  expect(html).toContain("window.Plotly = { v: 1 }")
  expect(html).not.toContain("/_openscience/lib/")
  expect(html).not.toContain("</script>*/")
  expect(html).toContain("<style>body { color: red }</style>")
  expect(html).not.toContain('src="app.js"')
  expect(html).toContain("fetch('data/series.json')")
  for (const secret of ["HIDDEN-SECRET", "OUTSIDE-SECRET", "OLD-EXPORT"]) {
    expect(html).not.toContain(secret)
    expect(html).not.toContain(Buffer.from(secret).toString("base64"))
  }
})

test("the offline export never rewrites tags inside code it already inlined", async () => {
  const dir = path.join(project, "visuals", "tags")
  await fs.mkdir(dir, { recursive: true })
  const code = `document.head.insertAdjacentHTML("beforeend", '<link rel="stylesheet" href="style.css">'); /* <head> */`
  await fs.writeFile(path.join(lib, "tags.js"), code)
  await fs.writeFile(path.join(dir, "style.css"), "body { color: blue }")
  await fs.writeFile(
    path.join(dir, "index.html"),
    `<!doctype html><html><head><title>t</title><script src="/_openscience/lib/tags.js"></script></head><body></body></html>`,
  )
  const html = await collectOffline({ file: path.join(dir, "index.html"), libDir: lib })
  expect(html).toContain(code)
  // The shim goes into the page's own head, before the library.
  expect(html.indexOf("<script>(function installOfflineShim")).toBeLessThan(html.indexOf(code))
  expect(html.indexOf("<head>")).toBeLessThan(html.indexOf("<script>(function installOfflineShim"))
})

test("the offline export refuses a missing library and a folder over the limit", async () => {
  await expect(
    collectOffline({ file: path.join(project, "visuals", "plot", "index.html"), libDir: path.join(tmp, "nolib") }),
  ).rejects.toThrow(/plotly\/plotly\.min\.js/)
  await expect(
    collectOffline({ file: path.join(project, "visuals", "plot", "index.html"), libDir: lib, limit: 40 }),
  ).rejects.toThrow(/larger than/)
  // A file is read up to the budget left, by its open handle's own size.
  const big = path.join(project, "visuals", "big")
  await fs.mkdir(big, { recursive: true })
  await fs.writeFile(path.join(big, "index.html"), "<html></html>")
  await fs.writeFile(path.join(big, "data.bin"), Buffer.alloc(3000))
  await expect(collectOffline({ file: path.join(big, "index.html"), libDir: lib, limit: 3000 })).rejects.toThrow(
    /larger than/,
  )
  expect(await collectOffline({ file: path.join(big, "index.html"), libDir: lib, limit: 10000 })).toContain("AAAA")
  expect(OFFLINE_LIMIT).toBe(50 * 1024 * 1024)
})

// ---------------------------------------------------------------- webm and png

const vint = (n: number) => {
  // 8-byte size, as Chromium writes them.
  const out = Buffer.alloc(8)
  let v = n
  for (let i = 7; i >= 0; i--) {
    out[i] = v % 256
    v = Math.floor(v / 256)
  }
  out[0] |= 0x01
  return out
}
const el = (id: number[], data: Buffer) => Buffer.concat([Buffer.from(id), vint(data.length), data])
const unknown = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
const block = (rel: number) => el([0xa3], Buffer.from([0x81, (rel >> 8) & 0xff, rel & 0xff, 0x80, 1, 2, 3]))
const cluster = (timecode: number, ...blocks: Buffer[]) =>
  Buffer.concat([
    Buffer.from([0x1f, 0x43, 0xb6, 0x75]),
    unknown,
    el([0xe7], Buffer.from([(timecode >> 8) & 0xff, timecode & 0xff])),
    ...blocks,
  ])

/** A WebM as Chromium's MediaRecorder writes it: no Duration, a segment and clusters of unknown size. */
function chromeWebm() {
  return Buffer.concat([
    el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], Buffer.from("webm"))),
    Buffer.from([0x18, 0x53, 0x80, 0x67]),
    unknown,
    el(
      [0x15, 0x49, 0xa9, 0x66],
      Buffer.concat([el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])), el([0x4d, 0x80], Buffer.from("Chrome"))]),
    ),
    el([0x16, 0x54, 0xae, 0x6b], Buffer.alloc(0)),
    cluster(0, block(0), block(33)),
    cluster(1000, block(0), block(100)),
  ])
}

test("a recording gets the Duration Chromium leaves out, and its clusters are untouched", () => {
  const input = chromeWebm()
  expect(webmDuration(input)).toBeUndefined()
  expect(webmLastTimestamp(input)).toBe(1100)
  const output = withWebmDuration(input, 10_000)
  expect(webmDuration(output)).toBe(10_000)
  expect(webmLastTimestamp(output)).toBe(1100)
  expect(output.length).toBe(input.length + 11)
  const clusters = Buffer.concat([cluster(0, block(0), block(33)), cluster(1000, block(0), block(100))])
  expect(output.subarray(output.length - clusters.length).equals(clusters)).toBe(true)
  // Patching again replaces the value instead of adding a second one.
  const again = withWebmDuration(output, 9_500)
  expect(again.length).toBe(output.length)
  expect(webmDuration(again)).toBe(9_500)
})

test("pngSize reads the size from the header", () => {
  const header = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header)
  header.write("IHDR", 12)
  header.writeUInt32BE(4323, 16)
  header.writeUInt32BE(900, 20)
  expect(pngSize(header)).toEqual({ width: 4323, height: 900 })
  expect(pngSize(Buffer.from("not a png"))).toBeUndefined()
})

// ---------------------------------------------------------------- figure sizes

test("a 183 mm figure at 600 dpi is 4323 px wide, laid out 692 CSS px wide", () => {
  const layout = paperLayout(183, 600)
  expect(layout.pixelWidth).toBe(4323)
  expect(layout.layoutWidth).toBe(692)
  const plan = rasterPlan(183, 600, 400)
  // Chromium captures whole CSS pixels (a 691.68 px clip gave 4319 px, measured):
  // the whole layout width is captured, at a scale that makes it 4323 px whether
  // Chromium rounds the device size up or to the nearest pixel.
  expect(plan.clip).toEqual({ x: 0, y: 0, width: 692, height: 400, scale: 1 })
  expect(Math.round(692 * plan.deviceScaleFactor)).toBe(4323)
  expect(Math.ceil(692 * plan.deviceScaleFactor)).toBe(4323)
  expect(plan.deviceScaleFactor).toBeCloseTo(600 / 96, 2)
  expect(plan.pixelHeight).toBe(Math.round(400 * plan.deviceScaleFactor))
})

test("a PNG over 16384 px on a side is refused with a lower dpi suggested", () => {
  expect(MAX_RASTER).toBe(16384)
  expect(() => rasterPlan(183, 600, 3000)).toThrow(/16384.*dpi/)
  expect(() => rasterPlan(250, 1200, 100)).not.toThrow()
})

test("paper mode reloads the same page with paper=1 and the width", () => {
  expect(paperURL("openscience-visual://0123/index.html", 183)).toBe(
    "openscience-visual://0123/index.html?paper=1&width_mm=183",
  )
  expect(paperURL("openscience-visual://0123/index.html?x=1#top", 89)).toBe(
    "openscience-visual://0123/index.html?x=1&paper=1&width_mm=89#top",
  )
})

// ---------------------------------------------------------------- tab capture

test("a visual page lets only the recorder's tab capture of it through, while it records", async () => {
  const { tabCaptureAllowed } = await import("../../../../frontend/desktop/src/visual/policy.mjs")
  // What Chromium asks the filmed page's session (measured in Electron 44).
  const capture = { mediaTypes: [], securityOrigin: "file:///", requestingUrl: "openscience-visual://0123/index.html" }
  expect(tabCaptureAllowed("media", capture, true)).toBe(true)
  expect(tabCaptureAllowed("media", capture, false)).toBe(false)
  // The page asking for its own camera or microphone, or anything else.
  expect(tabCaptureAllowed("media", { ...capture, mediaTypes: ["video"] }, true)).toBe(false)
  expect(tabCaptureAllowed("media", { ...capture, mediaTypes: ["audio"] }, true)).toBe(false)
  expect(tabCaptureAllowed("media", { ...capture, securityOrigin: "openscience-visual://0123" }, true)).toBe(false)
  expect(tabCaptureAllowed("media", { ...capture, mediaTypes: undefined }, true)).toBe(false)
  expect(tabCaptureAllowed("notifications", capture, true)).toBe(false)
})

test("a recording whose WebM cannot be walked to its last frame still reports the kept file", async () => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "os-record-")))
  try {
    const file = path.join(directory, "visuals", "a.html")
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, "<p>x</p>")
    // A truncated EBML header: the duration fix leaves it, the frame walk cannot read it.
    const truncated = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01])
    const page = {
      directory,
      file: () => file,
      open: async () => {},
      ctx: { deadline() {}, race: <T>(p: T) => p, stopped: false },
      rendering: (fn: (view: unknown) => Promise<unknown>) => fn({}),
      recorder: {
        record: async (_view: unknown, _opts: unknown, sink: (chunk: Buffer) => Promise<void>) => {
          await sink(truncated)
          return { elapsedMs: 1000 }
        },
      },
    }
    const { result } = (await recordVisual(page, { args: { duration: 1 } })) as { result: any }
    expect(result).toMatchObject({ path: "visuals/exports/a.webm", duration: 1, size: truncated.length })
    expect(await fs.readFile(path.join(directory, result.path))).toEqual(truncated)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})
