// Paper figures: the visual the person iterated on, laid out at a journal's
// column width and written as PDF, PNG and SVG with the state it was in. The
// page is always given back as it was. No "electron" import: the page driver
// is passed in (see cdp.mjs), so this is tested from bun.
import path from "node:path"
import { TWO_FRAMES } from "./cdp-page.mjs"
import { scaleFor } from "./cdp.mjs"
import {
  OUTPUT_LIMIT,
  SVG_EXPRESSION,
  checkFigureFree,
  checkFigureName,
  checkFormats,
  pngSize,
  svgText,
  writeFigure,
} from "./output.mjs"

export const FIGURE_TIMEOUT_MS = 60_000
export const MAX_RASTER = 16384
/** The tallest figure, in CSS px, for every format (a PDF page or a PNG of more is not a figure). */
export const MAX_HEIGHT = 16384
/** The state a page saves with its figure: parameters, not data. */
export const STATE_LIMIT = 1024 * 1024
const DEFAULT_WIDTH_MM = 183
const DEFAULT_DPI = 600
const CSS_DPI = 96
const MM_PER_INCH = 25.4
// Each step of giving the page back is bounded on its own: it runs even after the command stopped.
const RESTORE_STEP_MS = 15_000

/** The page's URL in paper mode: `paper=1` and the width, for a page without a paper hook. */
export function paperURL(url, widthMm) {
  const hash = url.indexOf("#")
  const base = hash < 0 ? url : url.slice(0, hash)
  const fragment = hash < 0 ? "" : url.slice(hash)
  const query = `paper=1&width_mm=${encodeURIComponent(String(widthMm))}`
  return `${base}${base.includes("?") ? "&" : "?"}${query}${fragment}`
}

/** The figure's width in CSS pixels as laid out (whole), and in image pixels at `dpi`. */
export function paperLayout(widthMm, dpi) {
  const inches = widthMm / MM_PER_INCH
  return { layoutWidth: Math.ceil(inches * CSS_DPI), pixelWidth: Math.round(inches * dpi) }
}

/**
 * How the PNG is captured: the page laid out at the paper width (whole CSS
 * pixels) and captured whole. Chromium floors a clip to whole CSS pixels (a
 * 691.68 px clip at 6.25 gave 4319 px, measured), so the scale factor is chosen
 * for the whole width instead: a quarter pixel under the target, so Chromium
 * rounding the device size up or to the nearest pixel both give `pixelWidth`.
 * @param {number} widthMm @param {number} dpi @param {number} height the content height, whole CSS px
 */
export function rasterPlan(widthMm, dpi, height) {
  const { layoutWidth, pixelWidth } = paperLayout(widthMm, dpi)
  const deviceScaleFactor = (pixelWidth - 0.25) / layoutWidth
  const pixelHeight = Math.round(height * deviceScaleFactor)
  if (pixelWidth > MAX_RASTER || pixelHeight > MAX_RASTER) {
    const fits = Math.floor((MAX_RASTER / Math.max(pixelWidth / dpi, pixelHeight / dpi)) * 0.999)
    throw new Error(
      `The PNG would be ${pixelWidth} × ${pixelHeight} px, over ${MAX_RASTER} px on a side; use a lower dpi (at most ${fits})`,
    )
  }
  return {
    layoutWidth,
    pixelWidth,
    pixelHeight,
    deviceScaleFactor,
    clip: { x: 0, y: 0, width: layoutWidth, height, scale: 1 },
  }
}

/** The figure the agent asked for, checked here too (never trust the backend). */
export function figureSpec(input) {
  if (!input || typeof input !== "object") throw new Error("figure needs `figure`: name, width_mm and formats")
  const name = checkFigureName(input.name)
  const widthMm = input.width_mm ?? DEFAULT_WIDTH_MM
  if (typeof widthMm !== "number" || !(widthMm >= 30 && widthMm <= 250)) throw new Error("width_mm must be 30 to 250")
  const dpi = input.dpi ?? DEFAULT_DPI
  if (typeof dpi !== "number" || !(dpi >= 150 && dpi <= 1200)) throw new Error("dpi must be 150 to 1200")
  return { name, widthMm, dpi, formats: checkFormats(input.formats) }
}

// The page's own functions run in its main world, so what they return is page data.
const HAS_PAPER = `typeof window.visualPaper?.enter === "function"`
const HAS_RASTER = `typeof window.visualFigure?.raster === "function"`
const STATE = `typeof window.visualState === "function" ? window.visualState() : null`
const HAS_RESTORE = `typeof window.visualState?.restore === "function"`
/** How long a reloaded page has to define `visualState.restore` (a page may define it after an await). */
export const HOOK_WAIT_MS = 5_000
/**
 * Gives the page its state back once it has `visualState.restore`, waiting up
 * to `waitMs` for it (0: only if it is there now). Only a page that had a
 * restore before the figure is waited for, so others are not held up.
 */
const restoreExpression = (state, waitMs) =>
  state === null
    ? "false"
    : `new Promise((resolve) => {
  const until = Date.now() + ${waitMs}
  const check = () => {
    if (typeof window.visualState?.restore === "function") resolve(true)
    else if (Date.now() >= until) resolve(false)
    else setTimeout(check, 50)
  }
  check()
}).then((ready) => ready && Promise.resolve(window.visualState.restore(${JSON.stringify(state)})).then(() => true))`
const enterExpression = (widthMm, state) =>
  `Promise.resolve(window.visualPaper.enter(${JSON.stringify({ widthMm, state })})).then(() => undefined)`
const rasterExpression = (dpi, widthMm) =>
  `Promise.resolve(window.visualFigure.raster(${JSON.stringify({ dpi, widthMm })})).then((v) => typeof v !== "string" ? null : v.length > ${OUTPUT_LIMIT} ? { tooLarge: v.length } : v)`
// Measured in the isolated world, at the top of the page.
const CONTENT_HEIGHT = `(() => {
  window.scrollTo(0, 0)
  const html = document.documentElement.getBoundingClientRect().height
  const body = document.body ? document.body.getBoundingClientRect().bottom : 0
  return Math.max(1, Math.ceil(Math.max(html, body)))
})()`

const bounded = (promise, ms) => {
  let timer
  const limit = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), ms)))
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

/** A PNG the page drew itself (`visualFigure.raster`): a data URL or base64, checked. */
function pagePNG(value) {
  if ((typeof value === "string" && value.length > OUTPUT_LIMIT) || (value && typeof value === "object"))
    throw new Error(`visualFigure.raster returned more than ${OUTPUT_LIMIT / 1024 / 1024} MB`)
  if (typeof value !== "string") throw new Error("visualFigure.raster did not return a PNG")
  const data = Buffer.from(value.replace(/^data:image\/png;base64,/, ""), "base64")
  const size = pngSize(data)
  if (!size) throw new Error("visualFigure.raster did not return a PNG")
  if (size.width > MAX_RASTER || size.height > MAX_RASTER)
    throw new Error(`visualFigure.raster returned a PNG over ${MAX_RASTER} px`)
  return data
}

/** The page's state, refused above 1 MB (it is saved beside the figure and restored into the page). */
function checkedState(value) {
  const state = value ?? null
  const size = Buffer.byteLength(JSON.stringify(state) ?? "null")
  if (size > STATE_LIMIT)
    throw new Error(
      `visualState() returned ${Math.ceil(size / 1024)} KB, over the 1 MB limit; keep the state to the parameters that set the view`,
    )
  return state
}

const message = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Renders the figure in paper mode and gives the page back as it was.
 * @param {any} page the executor's page driver @param {ReturnType<typeof figureSpec>} spec
 */
async function render(page, spec) {
  const { widthMm, dpi, formats } = spec
  const contents = page.contents()
  const url = contents.getURL()
  /** @type {{ ext: string, data: Buffer | string }[]} */
  const outputs = []
  /** @type {Record<string, string>} */
  const errors = {}
  let preview
  const state = checkedState(await page.main(STATE))
  const wait = (await page.main(HAS_RESTORE)) === true ? (page.hookWaitMs ?? HOOK_WAIT_MS) : 0
  // A crash-and-reload after the figure runs out its time brings back this page, not paper mode.
  page.ctx.recovery = { url, restore: restoreExpression(state, wait) }
  // The person sees the page as it was, not paper mode, until it is given back.
  const unfreeze = await page.freeze()
  try {
    if ((await page.main(HAS_PAPER)) === true) await page.main(enterExpression(widthMm, state))
    else {
      await page.load(paperURL(url, widthMm))
      await page.main(restoreExpression(state, wait))
    }
    const { layoutWidth } = paperLayout(widthMm, dpi)
    const viewport = async (height, deviceScaleFactor) => {
      await page.call("Emulation.setDeviceMetricsOverride", {
        width: layoutWidth,
        height,
        deviceScaleFactor,
        mobile: false,
      })
      await page.isolated(TWO_FRAMES)
    }
    await viewport(800, 1)
    const height = await page.isolated(CONTENT_HEIGHT)
    if (!(height <= MAX_HEIGHT))
      throw new Error(
        `The figure's content is ${height} CSS px tall in paper mode, over the ${MAX_HEIGHT} CSS px limit; lay the paper view out shorter`,
      )
    for (const format of formats) {
      if (format === "pdf") {
        const pdf = await page.ctx.race(
          contents.printToPDF({
            pageSize: { width: widthMm / 25.4, height: (height + 1) / CSS_DPI },
            printBackground: true,
            margins: { top: 0, bottom: 0, left: 0, right: 0 },
            pageRanges: "1",
          }),
        )
        outputs.push({ ext: "pdf", data: Buffer.from(pdf) })
      } else if (format === "svg") {
        const value = await page.isolated(SVG_EXPRESSION)
        try {
          outputs.push({ ext: "svg", data: svgText(value) })
        } catch (error) {
          errors.svg = message(error)
        }
      } else if (format === "png") {
        let plan
        try {
          plan = rasterPlan(widthMm, dpi, height)
        } catch (error) {
          errors.png = message(error)
          continue
        }
        if ((await page.main(HAS_RASTER)) === true) {
          const value = await page.main(rasterExpression(dpi, widthMm))
          try {
            outputs.push({ ext: "png", data: pagePNG(value) })
          } catch (error) {
            errors.png = message(error)
          }
          continue
        }
        await viewport(height, plan.deviceScaleFactor)
        const { data } = await page.call("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          clip: plan.clip,
        })
        outputs.push({ ext: "png", data: Buffer.from(data, "base64") })
        const scale = scaleFor(plan.pixelWidth, plan.pixelHeight)
        preview = (
          await page.call("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: true,
            clip: { ...plan.clip, scale },
          })
        ).data
      }
    }
    if (preview === undefined) {
      await viewport(height, 1)
      const scale = scaleFor(layoutWidth, height)
      preview = (
        await page.call("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: layoutWidth, height, scale },
        })
      ).data
    }
  } finally {
    await giveBack(page, url, state, wait)
    // Down once the page is back and has drawn (left to the reload when the figure ran out its time).
    await unfreeze()
  }
  return { outputs, errors, state, preview }
}

// The person sees the visual as before: no override, the normal page, its state.
// Run even when the command stopped (a take-over aborts a figure), so these
// calls bypass the command's own race, each step bounded and best effort.
async function giveBack(page, url, state, wait) {
  const raw = page.raw()
  const step = (fn) => bounded(Promise.resolve().then(fn), RESTORE_STEP_MS).catch(() => undefined)
  await step(() => raw.call("Emulation.clearDeviceMetricsOverride"))
  await step(() => raw.load(url))
  await step(() => raw.main(restoreExpression(state, wait)))
  await step(() => raw.frame())
}

/** The agent's `figure`: written paths (project-relative), any per-format error, and one preview. */
export async function figureVisual(page, command) {
  const spec = figureSpec(command.args.figure)
  // Refused before the page is touched; checked again as the files are created.
  await checkFigureFree(page.directory, spec.name)
  await page.open()
  page.ctx.deadline(page.figureTimeoutMs ?? FIGURE_TIMEOUT_MS)
  const file = page.file()
  const { outputs, errors, state, preview } = await page.rendering(() => render(page, spec))
  if (outputs.length === 0) throw new Error(Object.values(errors).join("; ") || "No figure format was produced")
  // Stopped meanwhile (a take-over, or out of time): nothing is written, so the report matches the disk.
  if (page.ctx.stopped) throw new Error("cancelled")
  const stopped = () => page.ctx.stopped
  const { paths } = await writeFigure(
    page.directory,
    spec.name,
    outputs,
    {
      visual: path.relative(page.directory, file).split(path.sep).join("/"),
      state,
      width_mm: spec.widthMm,
      dpi: spec.dpi,
      formats: outputs.map((o) => o.ext),
      created: new Date().toISOString(),
    },
    { stopped },
  )
  const written = outputs.find((o) => o.ext === "png")
  const png = written && pngSize(written.data)
  const result = {
    files: paths.slice(0, -1),
    state: paths.at(-1),
    width_mm: spec.widthMm,
    dpi: spec.dpi,
    ...(png ? { png_px: png } : {}),
    ...(Object.keys(errors).length ? { errors } : {}),
  }
  return { result, images: [{ mime: "image/png", data: preview, label: "figure preview" }] }
}
