import path from "path"
import z from "zod"
import { Filesystem } from "../util/filesystem"
import { Identifier } from "../id/id"
import { Instance } from "../project/instance"
import { RunPaths } from "../sandbox/run-paths"
import { SignInStorage } from "../sign-in-storage"
import { BrowserApproval } from "../browser/approval"
import { Sites } from "../browser/sites"
import { VisualChannel } from "../visual/channel"
import { Untrusted } from "../visual/untrusted"
import { Tool } from "./tool"
import DESCRIPTION from "./visual.txt"

const REFUSED =
  "The person has control of the visual. Carry on with other work; you will be told when they hand it back."
const QUEUED = "The person is looking at another file; it will open when they hand the visual back."
const OUTPUT_CAP = 4000
const ERRORS_SHOWN = 10
const ERROR_CAP = 300
// Result fields the page itself writes: a result carrying any of them goes
// out as untrusted JSON.
const PAGE_TEXT = ["state", "consoleErrors", "title", "stateError", "elements"]

export const Point = z.object({ x: z.number(), y: z.number() })

/** One cursor action, shared with the browser tool. */
export const Act = z.object({
  kind: z.enum(["click", "dblclick", "type", "key", "drag", "scroll", "set"]),
  label: z.string().max(80).describe("shown to the person beside the cursor"),
  text: z.string().optional(),
  key: z.string().optional(),
  value: z.string().optional(),
  to: z.object({ selector: z.string().optional(), point: Point.optional() }).optional(),
  dx: z.number().optional(),
  dy: z.number().optional(),
  capture: z.boolean().optional(),
  selector: z.string().optional().describe("the target; the same as the call's top-level `selector`"),
  point: Point.optional().describe("the target; the same as the call's top-level `point`"),
})

/** An example act call, for the errors that say where the target goes. */
export const ACT_EXAMPLE = `{"action":"act","selector":"#search","act":{"kind":"click","label":"Open search"}}`

/**
 * The call with an act's own `selector` or `point` moved to the top level,
 * where the shell reads the target. The same target in both places is fine;
 * two different ones are refused.
 */
export function actTarget<
  T extends {
    selector?: string
    point?: z.infer<typeof Point>
    act?: { selector?: string; point?: z.infer<typeof Point> }
  },
>(params: T): T {
  if (!params.act || (params.act.selector === undefined && params.act.point === undefined)) return params
  const { selector, point, ...act } = params.act
  const same = (a: unknown, b: unknown) => a === undefined || b === undefined || JSON.stringify(a) === JSON.stringify(b)
  if (!same(selector, params.selector) || !same(point, params.point))
    throw new Error(
      `act has a target inside \`act\` and a different one beside it; give one, beside \`act\`, e.g. ${ACT_EXAMPLE}`,
    )
  return {
    ...params,
    act,
    ...(selector !== undefined ? { selector } : {}),
    ...(point !== undefined ? { point } : {}),
  }
}

/** The error for an act that names no target. */
export function noTarget(kind: string, targets = "a `selector` or `point`") {
  return `act \`${kind}\` needs ${targets} beside \`act\` (at the top level of the call), e.g. ${ACT_EXAMPLE}`
}

const LINK_SHOWN = "The click followed a link to another site; the person sees it in the pane's link bar."
const LINK_NEVER = "The click followed a link the browser never opens."

export const VisualTool = Tool.define("visual", {
  description: DESCRIPTION,
  parameters: z.object({
    action: z.enum(["open", "capture", "frames", "act", "inspect", "record", "figure"]),
    file: z.string().optional().describe("open, record, figure: an .html file inside the project"),
    selector: z.string().optional().describe("capture one element, inspect, or the target of an act"),
    point: Point.optional(),
    act: Act.optional(),
    positions: z.array(z.number()).max(8).optional().describe("frames: values for the page's time control"),
    duration: z.number().positive().max(60).optional().describe("record: seconds"),
    figure: z
      .object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
        width_mm: z.number().min(30).max(250),
        formats: z.array(z.enum(["pdf", "svg", "png"])).min(1),
        dpi: z.number().min(150).max(1200).default(600),
      })
      .optional(),
  }),
  async execute(input, ctx) {
    const params = actTarget(input)
    const file = await resolveFile(params)
    validate(params)
    if (file && params.action === "record") await assertRunPath(path.join(path.dirname(file), "exports"), "write")
    if (params.action === "figure" && params.figure)
      for (const format of [...params.figure.formats, "state.json"])
        await assertRunPath(path.join(Instance.directory, "figures", `${params.figure.name}.${format}`), "write")

    const patterns: string[] = []
    if (file && params.action === "record") patterns.push(`${project(path.join(path.dirname(file), "exports"))}/*`)
    if (params.action === "figure" && params.figure)
      patterns.push(`${project(path.join(Instance.directory, "figures"))}/${params.figure.name}.*`)
    if (patterns.length) {
      await ctx.ask({
        permission: "edit",
        patterns,
        always: ["*"],
        metadata: { action: params.action, file },
      })
    }

    const { action, file: _file, ...rest } = params
    const args: Record<string, unknown> = { ...rest, ...(file ? { file } : {}) }
    const reply = await VisualChannel.send(
      { sessionID: ctx.sessionID, directory: Instance.directory, action, args },
      ctx.abort,
    )
    // Shown beside the tool's name in the chat ("Visual", then "Open").
    const title = action.charAt(0).toUpperCase() + action.slice(1)
    const metadata = (images: number) => ({ action, ...(file ? { file } : {}), images })

    if (reply.kind === "refused") return { title, output: REFUSED, metadata: metadata(0) }
    if (reply.kind === "queued") return { title, output: QUEUED, metadata: metadata(0) }

    const lines: string[] = []
    // An outside link the act clicked waits for the site answer; the address
    // is page-controlled, so it is never written into the output.
    const { outsideLink, ...result } = reply.result
    if (action === "act" && typeof outsideLink === "string") lines.push(await outside(ctx, outsideLink))
    reply.result = result
    // A figure's `state` is the path of its .state.json, not the page's state.
    const pageText = action !== "figure" && action !== "record" && PAGE_TEXT.some((key) => key in reply.result)
    if (action === "inspect" || pageText) {
      // Anything the page wrote (its state, console errors, title) is data
      // inside the untrusted JSON, never a line of its own.
      const { file: shown, title: pageTitle, ...result } = reply.result
      const named =
        typeof shown === "string" ? (path.isAbsolute(shown) ? project(shown) : shown) : file ? project(file) : undefined
      lines.push(
        Untrusted.json(
          "visual page",
          { ...(named ? { file: named } : {}), ...(typeof pageTitle === "string" ? { title: pageTitle } : {}) },
          inspected(result),
        ),
      )
    } else lines.push(...describe(reply.result))
    reply.images.forEach((image, index) => {
      lines.push(`Image ${index + 1}${image.label ? `: ${image.label}` : ""}`)
    })
    return {
      title,
      output: lines.join("\n") || "Done.",
      metadata: metadata(reply.images.length),
      attachments: reply.images.map((image) => ({
        id: Identifier.ascending("part"),
        sessionID: ctx.sessionID,
        messageID: ctx.messageID,
        type: "file" as const,
        mime: image.mime,
        url: `data:${image.mime};base64,${image.data}`,
      })),
    }
  },
})

/** Asks the site question for an outside link an act clicked, and tells the
 * shell whether the pane may offer it. */
async function outside(ctx: Tool.Context, url: string) {
  const opens = (() => {
    try {
      // A public http(s) name: never a local address or an IP literal.
      Sites.storable(Sites.origin(url))
      return true
    } catch {
      return false
    }
  })()
  // An address the browser never opens (not http(s)) is never offered. The
  // shell holds the link until it is answered, so it is answered even when
  // the question fails.
  let outcome: BrowserApproval.Outcome | undefined
  try {
    outcome = opens ? await BrowserApproval.site(ctx, url) : undefined
  } finally {
    await VisualChannel.send(
      {
        sessionID: ctx.sessionID,
        directory: Instance.directory,
        action: "visual_link",
        args: { allow: outcome === "allowed" },
      },
      ctx.abort,
    )
  }
  if (outcome === undefined) return LINK_NEVER
  return outcome === "allowed" ? LINK_SHOWN : BrowserApproval.refusal(outcome)
}

/**
 * The inspect result as the body of an untrusted JSON object. The page's state
 * comes first and whole, since the agent restores the person's view from it;
 * console errors are the last few, each shortened; the rest shares what is left
 * of the cap, with `elements` giving way first so the JSON stays valid.
 */
function inspected(result: Record<string, unknown>) {
  // The budget is measured on the wire form (quotes and `\u003c` count). The state's
  // own size is charged to it; console errors (at most 10 x 300 characters) and
  // the head sit outside it, as in phase 1.
  const wire = (value: unknown) => Untrusted.escape(JSON.stringify(value)).length
  const { state, consoleErrors, ...rest } = result
  const body: Record<string, unknown> = {}
  let used = 0
  if ("state" in result) {
    const size = wire(state ?? null)
    if (size > OUTPUT_CAP) {
      body.stateTooLarge = `state is ${size} characters; too large to show. Keep visualState() small: the parameters that set the view, not data.`
    } else {
      body.state = state ?? null
      used = size
    }
  }
  if (Array.isArray(consoleErrors) && consoleErrors.length) {
    const shown = consoleErrors.slice(-ERRORS_SHOWN)
    body.consoleErrorCount = consoleErrors.length
    body.consoleErrors = shown.map((error) => {
      const text = String(error)
      return text.length > ERROR_CAP ? `${text.slice(0, ERROR_CAP)}…` : text
    })
  }
  const cap = Math.max(500, OUTPUT_CAP - used)
  if (Object.keys(rest).length && wire(rest) > cap) {
    const elements = rest.elements
    if (Array.isArray(elements)) {
      const others = { ...rest, elements: [] as unknown[], elementsTruncated: true }
      const kept: unknown[] = []
      let total = wire(others)
      for (const element of elements) {
        const next = total + wire(element) + (kept.length ? 1 : 0)
        if (next > cap) break
        kept.push(element)
        total = next
      }
      if (total <= cap) {
        Object.assign(body, { ...others, elements: kept })
        return body
      }
    }
    // Cut the text, not the JSON; shrink until its wire form fits.
    const text = JSON.stringify(rest)
    let n = Math.min(text.length, cap)
    while (n > 0 && wire({ truncated: text.slice(0, n) }) > cap) {
      n = Math.min(n - 1, Math.floor((n * cap) / wire({ truncated: text.slice(0, n) })))
    }
    body.truncated = text.slice(0, n)
    return body
  }
  Object.assign(body, rest)
  return body
}

/**
 * A result that carries nothing the page wrote (an act's `done`, the
 * positions of frames, the paths of a recording or a figure) as text, capped.
 */
function describe(result: Record<string, unknown>) {
  if (!Object.keys(result).length) return []
  const text = JSON.stringify(result, null, 2)
  return [text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n[truncated]` : text]
}

/** The project-relative form of a path, as edit permission patterns use. */
function project(absolute: string) {
  return path.relative(Instance.worktree, absolute).split(path.sep).join("/")
}

/** The engine reads and writes these files outside the sandbox. */
async function assertRunPath(file: string, access: "read" | "write") {
  if (!RunPaths.active()) return
  const canonical = await Filesystem.canonical(file)
  if (!canonical) throw new Error(`${file} cannot be resolved`)
  RunPaths.assert(canonical, access)
}

async function resolveFile(params: { action: string; file?: string }) {
  const needed = params.action === "open" || params.action === "record" || params.action === "figure"
  if (!params.file) {
    if (needed) throw new Error(`visual ${params.action} needs \`file\`: an .html file inside the project`)
    return undefined
  }
  const resolved = path.resolve(Instance.directory, params.file)
  if (!/\.html?$/i.test(resolved)) throw new Error("The visual file must be an .html or .htm file")
  if (
    !Filesystem.contains(Instance.directory, resolved) ||
    !(await Filesystem.containsCanonical(Instance.directory, resolved))
  ) {
    throw new Error("The visual file must be inside the project folder")
  }
  if (
    path
      .relative(Instance.directory, resolved)
      .split(path.sep)
      .some((segment) => segment.startsWith("."))
  ) {
    throw new Error("The visual file cannot be in or under a hidden (dot) folder or have a dot-prefixed name")
  }
  await assertRunPath(resolved, "read")
  if (await SignInStorage.contains(resolved)) {
    throw new Error("The visual file cannot be in private sign-in storage")
  }
  return resolved
}

function validate(params: Tool.InferParameters<typeof VisualTool>) {
  const fail = (message: string): never => {
    throw new Error(message)
  }
  if (params.action === "act") {
    const act = params.act ?? fail("visual act needs `act`")
    const hasTarget = !!params.selector || !!params.point
    if (act.kind === "type" && !act.text) fail("act `type` needs `text`")
    if (act.kind === "key" && !act.key) fail("act `key` needs `key`")
    if (act.kind === "set" && (!params.selector || act.value === undefined)) {
      fail("act `set` needs `selector` (beside `act`) and `act.value`")
    }
    if (act.kind === "drag") {
      if (!hasTarget) fail(`act \`drag\` needs a source \`selector\` or \`point\` beside \`act\`, e.g. ${ACT_EXAMPLE}`)
      if (!act.to?.selector && !act.to?.point) fail("act `drag` needs `act.to` with a `selector` or `point`")
    }
    if ((act.kind === "click" || act.kind === "dblclick") && !hasTarget) fail(noTarget(act.kind))
  }
  if (params.action === "frames" && !params.positions?.length) fail("visual frames needs `positions` (1 to 8 values)")
  if (params.action === "record" && !params.duration) fail("visual record needs `duration` in seconds (at most 60)")
  if (params.action === "figure" && !params.figure) fail("visual figure needs `figure`")
}
