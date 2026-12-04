# Templates

Starting points that already meet the page contract. Copy one, change the content, keep the
contract. Each was checked in Chromium against the libraries in `/_openscience/lib/`.

Contents:

- The skeleton: an animated D3 chart with a parameter (SIR model)
- Plotly chart from a data file
- Mermaid diagram that steps through its nodes
- Mol* structure with a highlighted site
- three.js scene (and plain canvas)
- Data precomputed in Python
- KaTeX labels

## The skeleton: an animated D3 chart with a parameter

`visuals/sir.html`. The model runs in the page because it is cheap; the chart is SVG, so the
figure is vector and exports as SVG too.

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>SIR epidemic: how β moves the peak</title>
<script src="/_openscience/lib/d3.min.js"></script>
<style>
  html, body { margin: 0; background: #fff; color: #222; font: 14px Helvetica, Arial, sans-serif; }
  #figure { width: 100vw; height: calc(100vh - 48px); }
  #figure svg { display: block; width: 100%; height: 100%; }
  .controls { display: flex; gap: 20px; align-items: center; height: 48px; padding: 0 16px; }
  .axis text, .label { font-size: 13px; }
  body.paper .controls { display: none; }
  body.paper #figure { width: var(--paper-width); height: calc(var(--paper-width) * 0.55); }
  body.paper .axis text, body.paper .label { font-size: 8pt; }
</style>
</head>
<body>
<div id="figure"><svg data-visual-figure></svg></div>
<div class="controls">
  <label>β <input id="beta" type="range" min="0.1" max="0.8" step="0.01"> <output id="beta-out"></output></label>
  <button id="play">Play</button>
  <label>Day <input id="day" type="range" min="0" max="160" step="1"></label>
</div>
<script type="application/json" id="visual-state">{"beta": 0.3, "day": 160}</script>
<script>
const DAYS = 160
const GAMMA = 0.1
const NAMES = { S: "Susceptible", I: "Infected", R: "Recovered" }
const COLORS = { S: "#0072B2", I: "#D55E00", R: "#009E73" } // Okabe-Ito
const view = { beta: 0.3, day: DAYS, ...JSON.parse(document.getElementById("visual-state").textContent) }
const $ = (id) => document.getElementById(id)

function simulate(beta) {
  const out = []
  let S = 0.999, I = 0.001, R = 0
  const dt = 0.1
  for (let step = 0; step <= DAYS / dt; step++) {
    if (step % 10 === 0) out.push({ day: step * dt, S, I, R })
    const infections = beta * S * I * dt
    const recoveries = GAMMA * I * dt
    S -= infections
    I += infections - recoveries
    R += recoveries
  }
  return out
}

function draw() {
  const svg = d3.select("#figure svg")
  const box = svg.node().getBoundingClientRect()
  const paper = document.body.classList.contains("paper")
  const m = paper ? { top: 8, right: 76, bottom: 34, left: 46 } : { top: 16, right: 100, bottom: 44, left: 60 }
  const w = box.width - m.left - m.right
  const h = box.height - m.top - m.bottom
  const series = simulate(view.beta).filter((d) => d.day <= view.day)
  const x = d3.scaleLinear([0, DAYS], [0, w])
  const y = d3.scaleLinear([0, 1], [h, 0])
  svg.selectAll("*").remove()
  const g = svg.append("g").attr("transform", `translate(${m.left},${m.top})`)
  g.append("g").attr("class", "axis").attr("transform", `translate(0,${h})`).call(d3.axisBottom(x).ticks(paper ? 5 : 8))
  g.append("g").attr("class", "axis").call(d3.axisLeft(y).ticks(5, "%"))
  g.append("text").attr("class", "label").attr("x", w / 2).attr("y", h + m.bottom - 4)
    .attr("text-anchor", "middle").text("Day")
  g.append("text").attr("class", "label").attr("text-anchor", "middle")
    .attr("transform", `translate(${-m.left + 12},${h / 2}) rotate(-90)`).text("Share of population")
  const last = series.at(-1)
  // Direct labels, bottom up, pushed apart and above the axis so they never overlap.
  const gap = paper ? 12 : 18
  const labels = Object.keys(NAMES).map((key) => ({ key, y: y(last[key]) })).sort((a, b) => b.y - a.y)
  labels.forEach((label, i) => (label.y = Math.min(label.y, i ? labels[i - 1].y - gap : h - gap / 2)))
  for (const { key, y: labelY } of labels) {
    g.append("path").datum(series).attr("fill", "none").attr("stroke", COLORS[key]).attr("stroke-width", paper ? 1 : 2)
      .attr("d", d3.line((d) => x(d.day), (d) => y(d[key])))
    g.append("text").attr("class", "label").attr("x", x(last.day) + 6).attr("y", labelY).attr("dy", "0.35em")
      .attr("fill", COLORS[key]).text(NAMES[key])
  }
}

function sync() {
  $("beta").value = view.beta
  $("beta-out").value = Number(view.beta).toFixed(2)
  $("day").value = view.day
}

let timer = 0
function pause() {
  cancelAnimationFrame(timer)
  timer = 0
  $("play").textContent = "Play"
}
function tick() {
  view.day = Math.min(DAYS, view.day + 0.5)
  sync()
  draw()
  if (view.day < DAYS) timer = requestAnimationFrame(tick)
  else pause()
}
$("play").onclick = () => {
  if (timer) return pause()
  if (view.day >= DAYS) view.day = 0
  $("play").textContent = "Pause"
  timer = requestAnimationFrame(tick)
}
$("beta").oninput = (e) => { view.beta = Number(e.target.value); sync(); draw() }
$("day").oninput = (e) => { pause(); view.day = Number(e.target.value); draw() }
addEventListener("resize", draw)

window.visualState = () => ({ beta: view.beta, day: view.day })
window.visualState.restore = (state) => {
  pause()
  for (const key of ["beta", "day"]) if (typeof state?.[key] === "number") view[key] = state[key]
  sync()
  draw()
}
window.visualTime = {
  min: 0,
  max: DAYS,
  get: () => view.day,
  set(t) {
    pause()
    view.day = Math.min(DAYS, Math.max(0, t))
    sync()
    draw()
  },
}
window.visualPaper = {
  enter({ widthMm, state }) {
    document.body.classList.add("paper")
    document.body.style.setProperty("--paper-width", `${widthMm}mm`)
    window.visualState.restore(state)
  },
}

sync()
draw()
</script>
</body>
</html>
```

## Plotly chart from a data file

`visuals/dose.html` with `visuals/dose/data.json` (`[{"dose": 0.1, "response": 4.2}, ...]`).
Only what differs from the skeleton:

```html
<script src="/_openscience/lib/plotly.min.js"></script>
<style>
  html, body { margin: 0; background: #fff; }
  #figure { width: 100vw; height: 100vh; }
  body.paper #figure { width: auto; height: auto; }
</style>
<div id="figure"></div>
<script>
const el = document.getElementById("figure")
const font = (pt) => ({ family: "Helvetica, Arial, sans-serif", size: (pt * 96) / 72 })
const ready = fetch("dose/data.json")
  .then((response) => response.json())
  .then((rows) =>
    Plotly.newPlot(
      el,
      [{ x: rows.map((r) => r.dose), y: rows.map((r) => r.response), mode: "markers", name: "Observed", marker: { color: "#0072B2" } }],
      {
        margin: { t: 16, r: 16, b: 56, l: 64 },
        xaxis: { title: { text: "Dose (mg/kg)" }, type: "log" },
        yaxis: { title: { text: "Response (%)" } },
        font: font(10),
      },
      { responsive: true, displaylogo: false },
    ),
  )

window.visualState = () => ({
  x: el.layout?.xaxis.range,
  y: el.layout?.yaxis.range,
  hidden: el.data?.map((trace) => trace.visible === "legendonly"),
})
window.visualState.restore = async (state) => {
  await ready
  const update = {}
  if (state?.x) update["xaxis.range"] = state.x
  if (state?.y) update["yaxis.range"] = state.y
  if (Object.keys(update).length) await Plotly.relayout(el, update)
  if (state?.hidden) await Plotly.restyle(el, { visible: state.hidden.map((hidden) => (hidden ? "legendonly" : true)) })
}
window.visualPaper = {
  async enter({ widthMm, state }) {
    await ready
    document.body.classList.add("paper")
    const width = (widthMm / 25.4) * 96
    await Plotly.react(
      el,
      el.data,
      { ...el.layout, width, height: width * 0.62, font: font(8), margin: { t: 8, r: 8, b: 44, l: 52 } },
      { staticPlot: true },
    )
    await window.visualState.restore(state)
  },
}
</script>
```

Plotly draws in SVG, so the PDF is vector (`scattergl` and other WebGL traces are images in
it). Plotly splits a chart over several SVG layers, so its SVG export is not the figure: ask
for `pdf` and `png`.

## Mermaid diagram that steps through its nodes

A walkthrough: each step highlights one node, and `visualTime` steps through them.

```html
<script src="/_openscience/lib/mermaid.min.js"></script>
<style>
  html, body { margin: 0; background: #fff; }
  #figure { display: flex; justify-content: center; padding: 24px; }
  body.paper #figure { width: var(--paper-width); padding: 0; }
</style>
<div id="figure"></div>
<script type="text/plain" id="source">
flowchart LR
  reads[Raw reads] --> qc[Quality control] --> align[Alignment] --> counts[Count matrix]
</script>
<script type="application/json" id="visual-state">{"step": 0}</script>
<script>
const STEPS = ["reads", "qc", "align", "counts"]
const view = { step: 0, ...JSON.parse(document.getElementById("visual-state").textContent) }
const figure = document.getElementById("figure")
let renders = 0

async function draw() {
  const paper = document.body.classList.contains("paper")
  mermaid.initialize({
    startOnLoad: false,
    theme: "base",
    themeVariables: {
      fontFamily: "Helvetica, Arial, sans-serif",
      fontSize: paper ? "11px" : "16px", // 11 px is about 8 pt at print size
      primaryColor: "#ffffff",
      primaryBorderColor: "#555555",
      lineColor: "#555555",
    },
  })
  const source = `${document.getElementById("source").textContent}
classDef active fill:#E69F00,stroke:#333333
class ${STEPS[view.step]} active`
  const { svg } = await mermaid.render(`diagram-${++renders}`, source)
  figure.innerHTML = svg
  const el = figure.querySelector("svg")
  el.setAttribute("data-visual-figure", "") // the svg the SVG export takes
  if (paper) {
    // Natural size, shrunk only if wider than the column: text stays near 8 pt.
    const [, , width, height] = el.getAttribute("viewBox").split(/\s+/).map(Number)
    el.setAttribute("width", width)
    el.setAttribute("height", height)
    el.style.maxWidth = "100%"
    el.style.height = "auto"
  }
}

window.visualState = () => ({ step: view.step })
window.visualState.restore = (state) => {
  if (Number.isInteger(state?.step)) view.step = Math.min(STEPS.length - 1, Math.max(0, state.step))
  return draw()
}
window.visualTime = {
  min: 0,
  max: STEPS.length - 1,
  get: () => view.step,
  set: (t) => window.visualState.restore({ step: Math.round(t) }),
}
window.visualPaper = {
  enter({ widthMm, state }) {
    document.body.classList.add("paper")
    document.body.style.setProperty("--paper-width", `${widthMm}mm`)
    return window.visualState.restore(state)
  },
}
draw()
</script>
```

If the diagram is wider than the column in paper mode, its text shrinks below 7 pt: change
the direction (`flowchart TB`) or shorten labels rather than accept it.

## Mol* structure with a highlighted site

`visuals/protease/index.html` with `visuals/protease/1hsg.cif` beside it (download the file
with Python or `bash` first; the page cannot). The scene is built with MolViewSpec, which
ships inside `molstar.js`.

```html
<link rel="stylesheet" href="/_openscience/lib/molstar.css">
<script src="/_openscience/lib/molstar.js"></script>
<style>
  html, body { margin: 0; background: #fff; }
  #viewer { position: relative; width: 100vw; height: 100vh; }
  body.paper #viewer { width: var(--paper-width); height: calc(var(--paper-width) * 0.75); }
  .msp-state-snapshot-viewport-controls { display: none; }
  body.paper .msp-viewport-controls { display: none; }
  body.paper .msp-plugin .msp-layout-standard { border: 0; }
</style>
<div id="viewer"></div>
<script type="application/json" id="visual-state">{"camera": null}</script>
<script type="module">
// The hooks exist before anything is awaited; they wait for the structure themselves.
const view = { camera: null, ...JSON.parse(document.getElementById("visual-state").textContent) }
let plugin
const ready = start()

window.visualState = () => ({ camera: plugin?.canvas3d?.camera.getSnapshot() ?? view.camera })
window.visualState.restore = async (state) => {
  await ready
  if (state?.camera) plugin.canvas3d?.requestCameraReset({ snapshot: state.camera, durationMs: 0 })
}
window.visualPaper = {
  async enter({ widthMm, state }) {
    await ready
    document.body.classList.add("paper")
    document.body.style.setProperty("--paper-width", `${widthMm}mm`)
    // Print resolution: the PDF holds the canvas at its own size.
    plugin.canvas3dContext?.setProps({ resolutionMode: "native", pixelScale: Math.max(1, 600 / 96 / devicePixelRatio) })
    plugin.canvas3d?.setProps({ camera: { helper: { axes: { name: "off", params: {} } } } })
    plugin.canvas3d?.handleResize()
    await window.visualState.restore(state)
  },
}
window.visualFigure = {
  async raster({ dpi, widthMm }) {
    await ready
    const helper = plugin.helpers.viewportScreenshot
    const box = document.getElementById("viewer").getBoundingClientRect()
    const width = Math.round((widthMm / 25.4) * dpi)
    const height = Math.round((width * box.height) / box.width)
    helper.behaviors.values.next({ ...helper.behaviors.values.value, resolution: { name: "custom", params: { width, height } } })
    return helper.getImageDataUri()
  },
}

async function start() {
  const viewer = await molstar.Viewer.create("viewer", {
    layoutIsExpanded: false,
    layoutShowControls: false,
    layoutShowSequence: false,
    layoutShowLog: false,
    layoutShowLeftPanel: false,
    viewportShowExpand: false,
    viewportShowSelectionMode: false,
    viewportShowAnimation: false,
    viewportShowTrajectoryControls: false,
    viewportShowToggleFullscreen: false,
    viewportShowScreenshotControls: false,
    viewportShowSettings: false,
  })
  plugin = viewer.plugin
  const mvs = molstar.PluginExtensions.mvs
  const builder = mvs.createBuilder()
  const structure = builder.download({ url: "1hsg.cif" }).parse({ format: "mmcif" }).modelStructure({})
  structure.component({ selector: "polymer" }).representation({ type: "cartoon" }).color({ color: "#BBBBBB" })
  structure
    .component({ selector: { label_asym_id: "A", beg_label_seq_id: 25, end_label_seq_id: 27 } })
    .representation({ type: "ball_and_stick" })
    .color({ color: "#D55E00" })
  structure.component({ selector: "ligand" }).representation({ type: "ball_and_stick" }).color({ color: "#0072B2" })
  await mvs.loadMVS(plugin, builder.getState(), { sourceUrl: location.href, replaceExisting: true })
  // The view the page opens in, applied before the hooks report ready.
  if (view.camera) plugin.canvas3d?.requestCameraReset({ snapshot: view.camera, durationMs: 0 })
}
</script>
```

Selectors take `label_asym_id`, `label_seq_id` ranges, `auth_asym_id`, `auth_seq_id` and the
static names `polymer`, `protein`, `nucleic`, `ligand`, `ion`, `water`. Mol* draws in WebGL,
so the figure's PNG comes from `visualFigure.raster` and the PDF holds an image; label the
site in the caption or in HTML over the viewer, not inside the 3D scene.

## three.js scene (and plain canvas)

The add-ons under three's `examples/jsm` (OrbitControls, loaders) are not shipped; write the
few lines you need, as the orbit below does.

```html
<style>
  html, body { margin: 0; background: #fff; }
  #figure { width: 100vw; height: 100vh; touch-action: none; }
  body.paper #figure { width: var(--paper-width); height: calc(var(--paper-width) * 0.6); }
</style>
<div id="figure"></div>
<script type="application/json" id="visual-state">{"yaw": 0.6, "pitch": 0.3, "distance": 6, "t": 0}</script>
<script type="module">
import * as THREE from "/_openscience/lib/three.module.js"

const view = { yaw: 0.6, pitch: 0.3, distance: 6, t: 0, ...JSON.parse(document.getElementById("visual-state").textContent) }
const el = document.getElementById("figure")
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
el.append(renderer.domElement)
const scene = new THREE.Scene()
scene.background = new THREE.Color("#ffffff")
scene.add(new THREE.AmbientLight(0xffffff, 0.6))
const light = new THREE.DirectionalLight(0xffffff, 1.2)
light.position.set(3, 5, 4)
scene.add(light)
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100)
const body = new THREE.Mesh(new THREE.SphereGeometry(0.3, 32, 16), new THREE.MeshStandardMaterial({ color: "#0072B2" }))
scene.add(body)

function draw() {
  const box = el.getBoundingClientRect()
  const paper = document.body.classList.contains("paper")
  // Print resolution in paper mode: the PDF keeps the canvas at its backing-store size.
  renderer.setPixelRatio(paper ? Math.max(devicePixelRatio, 600 / 96) : devicePixelRatio)
  renderer.setSize(box.width, box.height)
  camera.aspect = box.width / box.height
  camera.updateProjectionMatrix()
  const c = Math.cos(view.pitch)
  camera.position.set(view.distance * c * Math.sin(view.yaw), view.distance * Math.sin(view.pitch), view.distance * c * Math.cos(view.yaw))
  camera.lookAt(0, 0, 0)
  body.position.set(2 * Math.cos(view.t), 0, 2 * Math.sin(view.t))
  renderer.render(scene, camera)
}

let drag = null
el.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY }; el.setPointerCapture(e.pointerId) })
el.addEventListener("pointerup", () => { drag = null })
el.addEventListener("pointermove", (e) => {
  if (!drag) return
  view.yaw -= (e.clientX - drag.x) * 0.01
  view.pitch = Math.max(-1.4, Math.min(1.4, view.pitch + (e.clientY - drag.y) * 0.01))
  drag = { x: e.clientX, y: e.clientY }
  draw()
})
el.addEventListener("wheel", (e) => {
  e.preventDefault()
  view.distance = Math.max(2, Math.min(20, view.distance * Math.exp(e.deltaY * 0.001)))
  draw()
}, { passive: false })
addEventListener("resize", draw)

const KEYS = ["yaw", "pitch", "distance", "t"]
window.visualState = () => Object.fromEntries(KEYS.map((key) => [key, view[key]]))
window.visualState.restore = (state) => {
  for (const key of KEYS) if (typeof state?.[key] === "number") view[key] = state[key]
  draw()
}
window.visualTime = { min: 0, max: 2 * Math.PI, get: () => view.t, set: (t) => window.visualState.restore({ t }) }
window.visualPaper = {
  enter({ widthMm, state }) {
    document.body.classList.add("paper")
    document.body.style.setProperty("--paper-width", `${widthMm}mm`)
    window.visualState.restore(state)
  },
}
draw()
</script>
```

A plain 2D canvas follows the same pattern without a library: size the backing store from
the CSS box times the same pixel ratio, `ctx.setTransform(ratio, 0, 0, ratio, 0, 0)`, and
redraw on `resize`.

## Data precomputed in Python

Heavy models run once; the page plays the result back.

```python
import json
from pathlib import Path

import numpy as np

out = Path("visuals/diffusion")
out.mkdir(parents=True, exist_ok=True)
field = simulate()  # your model: shape (frames, ny, nx)
field.astype("<f4").tofile(out / "field.bin")  # large arrays as little-endian float32
(out / "meta.json").write_text(json.dumps({"shape": list(field.shape), "dt": 0.05, "units": "mM"}))
```

```js
const ready = Promise.all([
  fetch("diffusion/meta.json").then((r) => r.json()),
  fetch("diffusion/field.bin").then((r) => r.arrayBuffer()),
]).then(([meta, buffer]) => {
  const [frames, ny, nx] = meta.shape
  const field = new Float32Array(buffer)
  const frame = (i) => field.subarray(i * ny * nx, (i + 1) * ny * nx)
  // visualTime: min 0, max frames - 1; set(t) draws frame(Math.round(t))
})
```

Small results can go straight into JSON. Write the script beside the data
(`visuals/diffusion/simulate.py`) so the visual can be regenerated.

## KaTeX labels

For maths in HTML labels, titles and controls (not inside an SVG chart):

```html
<link rel="stylesheet" href="/_openscience/lib/katex.min.css">
<script src="/_openscience/lib/katex.min.js"></script>
<span id="r0"></span>
<script>
katex.render(String.raw`R_0 = \beta / \gamma`, document.getElementById("r0"), { throwOnError: false })
</script>
```

KaTeX output is HTML text: vector in the PDF, absent from the SVG export.
