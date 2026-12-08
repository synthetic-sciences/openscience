# The page contract

What every visual exposes so the desktop app, the `visual` tool and the person can work with
it. The app calls these names exactly.

Contents:

- Layout and files
- The initial-state block
- `visualState` and `visualState.restore`
- `visualTime`
- Paper mode: `visualPaper.enter` or the URL flag
- `visualFigure.raster`
- What the app does with them
- The SVG export

## Layout and files

```
visuals/
  sir.html              the page
  sir/                  its data: JSON, CSV, binary frames, structures
    frames.json
  exports/              recordings and the pane's exports (written by the app)
figures/
  sir-peak.pdf .png .svg
  sir-peak.state.json   written by the app with each figure
```

Or `visuals/<name>/index.html` with its data beside it; exports then go to
`visuals/<name>/exports/`.

- The page reads only files under the folder that holds the `.html` file, by relative URL
  (`fetch("sir/frames.json")`). No dot-named files or folders, no network, no CDN.
- Libraries come only from `/_openscience/lib/` (see the table in SKILL.md).
- On screen, the page fills the pane: `body { margin: 0 }`, a figure area plus a slim row of
  controls. Draw at `devicePixelRatio` and redraw on `resize`.

## The initial-state block

The view the page opens in. It is a JSON block in the page, read synchronously at start:

```html
<script type="application/json" id="visual-state">{"beta": 0.3, "gamma": 0.1, "day": 0}</script>
```

```js
const view = { beta: 0.3, gamma: 0.1, day: 0, ...JSON.parse(document.getElementById("visual-state").textContent) }
```

To keep the person's view across an edit, write the `state` that `inspect` returned into
this block before you reopen the page. To revise a figure, write the `state` from
`figures/<name>.state.json` here.

## `visualState` and `visualState.restore`

```js
window.visualState = () => ({ beta: view.beta, gamma: view.gamma, day: view.day, camera: camera() })
window.visualState.restore = async (state) => {
  await ready // data or structure loaded
  Object.assign(view, pick(state, ["beta", "gamma", "day"]))
  if (state.camera) setCamera(state.camera)
  sync() // inputs show the values
  draw()
}
```

- `visualState()` returns plain JSON (it may return a Promise): everything the person's view
  depends on. Parameters, camera and zoom, the current frame or time, which series are
  shown, the selection, and `scrollX`/`scrollY` if the page scrolls. Pause on restore.
- Parameters, not data. `inspect` shows the first 4000 characters of its output, and a
  figure refuses a state over 1 MB; keep it to a few hundred bytes.
- Define every hook synchronously, before any `await`, as the templates do: the app reads
  and restores state right after a load, and waits at most 5 s for `visualState.restore` to
  appear. Apply the initial-state block inside start-up, before `ready` resolves, so it
  never overwrites a state the app restores.
- `restore(state)` accepts anything `visualState()` returned, waits until the page is ready,
  applies it, redraws, and resolves after drawing. Missing or unknown keys keep their
  defaults, so an older state still loads after an edit.

## `visualTime`

For anything that animates or steps:

```js
window.visualTime = {
  min: 0,
  max: 160,
  get: () => view.day,
  set(t) {
    pause()
    view.day = Math.min(160, Math.max(0, t))
    sync()
    draw()
  },
}
```

- `set(t)` pauses playback, draws time `t` and returns after drawing (or returns a Promise
  that resolves then). `frames` calls it at each position, waits two frames and captures.
- Units are the page's own (days, steps, frame index); `frames` positions are values in
  `[min, max]`, at most 8 per call.
- Without `visualTime`, `frames` can move a scrubber instead: pass the `selector` of an
  `<input type="range">`, and it sets the value and fires `input` and `change`. A page with
  neither cannot be framed.
- A page that replaces `requestAnimationFrame` still works (the app waits at most 1 s for a
  frame), but draw synchronously in `set` rather than on the next tick.

## Paper mode: `visualPaper.enter` or the URL flag

The layout a figure is rendered from: fixed width, no controls, journal typography.

```js
window.visualPaper = {
  async enter({ widthMm, state }) {
    document.body.classList.add("paper")
    document.body.style.setProperty("--paper-width", `${widthMm}mm`)
    await window.visualState.restore(state)
  },
}
```

- If the page has no `visualPaper.enter`, the app reloads it with `?paper=1&width_mm=<w>`
  and calls `visualState.restore(state)`; read `new URLSearchParams(location.search)` at
  start and enter paper mode yourself.
- The app lays the page out at the paper width (1 CSS px = 1/96 inch), so CSS `pt` and `mm`
  are print sizes: text 7–9 pt (`font-size: 8pt`; 8 pt is 10.67 CSS px for libraries that
  take px), lines at least 0.5 pt.
- Hide every control, tooltip and hover-only element; white background; one sans-serif
  face; stop the animation at the restored frame.
- Give the figure an explicit height in `mm` (or from the width). Do not use `vh` or `vw`
  in paper mode: the app measures the page's height and resizes the viewport to it. The
  figure is the whole document's height, at most 16384 CSS px.
- Canvas and WebGL: the PDF holds the canvas as an image at its backing-store size. In
  paper mode size the backing store for print (`Math.max(devicePixelRatio, 600 / 96)` times
  the CSS size), and keep text in HTML or SVG over the canvas so it stays vector. For
  three.js create the renderer with `preserveDrawingBuffer: true`.

## `visualFigure.raster`

Optional. When present, the app uses it for the PNG instead of a screenshot:

```js
window.visualFigure = {
  async raster({ dpi, widthMm }) {
    return pngDataUrl // "data:image/png;base64,..."
  },
}
```

It must return a PNG data URL of at most 50 MB and 16384 px on a side. Mol* pages use Mol*'s
own image export here (see templates.md); other pages leave it out.

## What the app does with them

- `inspect` returns `visualState()` as `state`, with console errors and any elements you
  named.
- `frames` calls `visualTime.set(t)` (or moves the scrubber) for each position.
- `figure` reads `visualState()`, enters paper mode (`visualPaper.enter`, else the URL flag
  and `visualState.restore`), measures the page, prints the PDF, serialises the largest
  `<svg>` for SVG (see below), captures the PNG at the dpi (or calls `visualFigure.raster`),
  writes `figures/<name>.state.json`, then reloads the page normally and calls
  `visualState.restore(state)`, so the person's view comes back.
- A page that hangs is reloaded ("The page stopped responding and was reloaded"); it comes
  back in its initial state, except during a figure, when the state is restored too.

## The SVG export

The figure's `svg` format and the pane's SVG export take the `<svg>` element marked
`data-visual-figure`. Without one they take the largest visible top-level `<svg>` of at least
64 × 64 CSS px, and fail with "This visual has no SVG element to export" when there is none.
Mark the figure's own `<svg>` (`<svg data-visual-figure>`), so a toolbar icon or a library's
hidden helper is never exported in its place.
