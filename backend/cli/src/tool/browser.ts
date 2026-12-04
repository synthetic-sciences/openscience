import z from "zod"
import { Identifier } from "../id/id"
import { Instance } from "../project/instance"
import { BrowserApproval, BrowserSites } from "../browser/approval"
import { BrowserGuard } from "../browser/guard"
import { Sites } from "../browser/sites"
import { Provenance } from "../science/provenance/store"
import { VisualChannel } from "../visual/channel"
import { Untrusted } from "../visual/untrusted"
import { Act, Point } from "./visual"
import { Tool } from "./tool"
import DESCRIPTION from "./browser.txt"

const Parameters = z.object({
  action: z.enum([
    "open",
    "read",
    "extract",
    "act",
    "capture",
    "back",
    "forward",
    "reload",
    "tabs",
    "download",
    "upload",
    "handover",
  ]),
  url: z.string().optional().describe("open: the http(s) address"),
  tab: z.string().optional().describe("a website tab id from `tabs`; default the current tab"),
  new_tab: z.boolean().optional().describe("open: in a new tab"),
  selector: z.string().optional().describe("extract, capture, act: a CSS selector"),
  kind: z.enum(["table", "list", "links"]).optional().describe("extract: what to take"),
  point: Point.optional(),
  act: Act.optional(),
  op: z.enum(["list", "switch", "close"]).optional().describe("tabs: default list"),
  file: z.string().optional(),
  note: z.string().max(200).optional(),
})
type Params = z.infer<typeof Parameters>
type Action = Params["action"]
type Refused = "denied" | "blocked" | "not answered" | "person"

// What a website result carries besides its url and title, all of it inside
// the untrusted JSON.
const BODY = ["tab", "status", "signedIn", "data", "tabs", "closed", "done"] as const
// Results the person's sign-in can show in: reading one is a signed-in read.
const READS = new Set<Action>(["read", "extract", "capture"])
// Results recorded as evidence.
const SOURCES = new Set<Action>(["open", "read", "extract"])
// Actions on the page a tab shows: a refusal for an unapproved site asks first.
const ON_PAGE = new Set<Action>(["read", "extract", "act", "capture", "back", "forward", "reload"])
// Site questions one call may ask for a page that keeps moving.
const ASKS = 3

export const BrowserTool = Tool.define("browser", {
  description: DESCRIPTION,
  parameters: Parameters,
  async execute(params, ctx) {
    validate(params)
    const action = params.action
    const title = `browser ${action}`
    const turn = BrowserSites.turn(ctx)
    const refused = (reason: Refused, head: { url?: string; title?: string } = {}, tab?: unknown) => ({
      title,
      output: `${reason === "person" ? BrowserGuard.Refusal.control : BrowserApproval.refusal(reason)}\n${Untrusted.json(
        "website",
        head,
        { ...(typeof tab === "string" && tab ? { tab } : {}), refused: reason },
      )}`,
      metadata: { action, refused: reason, images: 0 },
    })

    let sites = await BrowserSites.effective(ctx.sessionID, turn)
    if (action === "open") {
      const outcome = await BrowserApproval.site(ctx, params.url!)
      if (outcome !== "allowed") return refused(outcome, { url: params.url })
      sites = BrowserSites.including(await BrowserSites.effective(ctx.sessionID, turn), params.url!)
    }

    const send = (name: VisualChannel.Action, args: Record<string, unknown>) =>
      VisualChannel.send(
        { sessionID: ctx.sessionID, directory: Instance.directory, action: name, args: { ...args, sites } },
        ctx.abort,
      )
    const args = commandArgs(params)
    let reply = await send(`browser_${action}` as VisualChannel.Action, args)
    if (reply.kind !== "ok") return refused("person")

    // The tab is on a site the lists do not approve (a page that moved itself
    // there, or a frame of another site): the agent's action asks first, then
    // runs again. The shell refuses before doing anything on the page.
    for (let asked = 0; ON_PAGE.has(action); asked++) {
      const moved = refusal(reply.result.refused)
      if (moved?.reason !== "unapproved") break
      if (asked === ASKS) throw new Error("The page kept moving to other sites; nothing was done on it.")
      const url = siteURL(reply.result.url, moved.host)
      const outcome = url ? await BrowserApproval.site(ctx, url) : "denied"
      if (outcome !== "allowed") return refused(outcome, head(reply.result), reply.result.tab)
      sites = BrowserSites.including(await BrowserSites.effective(ctx.sessionID, turn), url!)
      reply = await send(`browser_${action}` as VisualChannel.Action, args)
      if (reply.kind !== "ok") return refused("person")
    }

    const result = reply.result
    // Confirmations arrive in a later version: until then every held step
    // (a new site, a submission, a download, an upload) is declined.
    if (Array.isArray(result.pending)) {
      for (const item of result.pending) {
        const id = (item as { id?: unknown } | null)?.id
        if (typeof id !== "string") continue
        const answered = await send("browser_confirm", {
          id,
          allow: false,
          reason: "denied",
          ...(typeof result.tab === "string" && result.tab ? { tab: result.tab } : {}),
        })
        if (answered.kind !== "ok") return refused("person")
      }
    }

    // The gate's one refusal shape: a blocked site.
    const gate = refusal(result.refused)
    if (gate?.reason === "blocked") {
      await BrowserGuard.refuse(ctx.sessionID, gate.host)
      return refused("blocked", head(result), result.tab)
    }
    if (gate) throw new Error("The tab is on a site that is not approved; nothing was done on it.")

    const shown = head(result)
    if (result.signedIn === true && READS.has(action)) await BrowserGuard.markSignedInRead(ctx.sessionID)
    const source = SOURCES.has(action) && shown.url ? await evidence(ctx.sessionID, shown.url, shown.title) : undefined

    const body: Record<string, unknown> = {}
    for (const key of BODY) if (result[key] !== undefined) body[key] = result[key]
    if (source) body.evidence = source
    return {
      title,
      output: Untrusted.json("website", shown, body),
      metadata: { action, images: reply.images.length },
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

/** The shell's arguments for one command; `sites` is added on send. */
function commandArgs(params: Params) {
  const args: Record<string, unknown> = {}
  if (params.url !== undefined) args.url = params.url
  if (params.tab !== undefined) args.tab = params.tab
  if (params.new_tab !== undefined) args.newTab = params.new_tab
  if (params.selector !== undefined) args.selector = params.selector
  if (params.kind !== undefined) args.kind = params.kind
  if (params.point !== undefined) args.point = params.point
  if (params.act !== undefined) args.act = params.act
  if (params.op !== undefined) args.op = params.op
  return args
}

function head(result: Record<string, unknown>) {
  return {
    ...(typeof result.url === "string" && result.url ? { url: result.url } : {}),
    ...(typeof result.title === "string" ? { title: result.title } : {}),
  }
}

function refusal(value: unknown): { reason: string; host: string } | undefined {
  if (!value || typeof value !== "object") return
  const { reason, host } = value as { reason?: unknown; host?: unknown }
  if (typeof reason !== "string" || typeof host !== "string" || !host) return
  return { reason, host }
}

/** The address to ask about for a refused host: the tab's own URL when it
 * is on that host, else the host on the tab's scheme. */
function siteURL(current: unknown, host: string): string | undefined {
  const page = typeof current === "string" ? URL.parse(current) : null
  const name = (value: string) => (value.endsWith(".") ? value.slice(0, -1) : value).toLowerCase()
  if (page && name(page.hostname) === name(host)) return page.href
  const scheme = page?.protocol === "http:" ? "http:" : "https:"
  const built = URL.parse(`${scheme}//${host}/`)
  return built?.href
}

/** Records the page as a source in the task record; returns its id. */
async function evidence(sessionID: string, url: string, title: string | undefined) {
  const recorded = (() => {
    try {
      return Sites.evidenceURL(url)
    } catch {
      return undefined
    }
  })()
  if (!recorded) return
  const node = await Provenance.recordOwned({ projectID: Instance.project.id, directory: Instance.directory }, {
    kind: "source",
    label: recorded,
    meta: { url: recorded, title, at: new Date().toISOString(), sessionID, via: "browser" },
  } as Parameters<typeof Provenance.recordOwned>[1])
  return node.id
}

function validate(params: Params) {
  const fail = (message: string): never => {
    throw new Error(message)
  }
  const action = params.action
  if (action === "download" || action === "upload" || action === "handover") {
    fail(`browser ${action} is not available yet`)
  }
  if (action === "open") {
    if (!params.url) fail("browser open needs `url`")
    try {
      Sites.origin(params.url!)
    } catch {
      fail("browser open needs `url` as an http(s) address")
    }
  }
  if (action === "extract") {
    if (!params.selector) fail("browser extract needs `selector`")
    if (!params.kind) fail("browser extract needs `kind`: table, list or links")
  }
  if (action === "act") {
    const act = params.act ?? fail("browser act needs `act`")
    const target = !!params.selector || !!params.point
    if (act.kind === "type" && !act.text) fail("act `type` needs `text`")
    if (act.kind === "key" && !act.key) fail("act `key` needs `key`")
    if (act.kind === "set" && (!params.selector || act.value === undefined))
      fail("act `set` needs `selector` and `value`")
    if (act.kind === "drag" && (!target || (!act.to?.selector && !act.to?.point))) {
      fail("act `drag` needs a source `selector` or `point` and `act.to`")
    }
    if ((act.kind === "click" || act.kind === "dblclick") && !target) {
      fail(`act \`${act.kind}\` needs a \`selector\` or \`point\``)
    }
  }
  if (action === "tabs" && (params.op === "switch" || params.op === "close") && !params.tab) {
    fail(`browser tabs ${params.op} needs \`tab\``)
  }
}
