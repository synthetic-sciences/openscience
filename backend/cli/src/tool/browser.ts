import fs from "node:fs/promises"
import path from "node:path"
import z from "zod"
import { Identifier } from "../id/id"
import { Instance } from "../project/instance"
import { BrowserApproval, BrowserSites } from "../browser/approval"
import { BrowserGuard } from "../browser/guard"
import { BrowserTrace } from "../browser/trace"
import { RunPaths } from "../sandbox/run-paths"
import { SignInStorage } from "../sign-in-storage"
import { Sites } from "../browser/sites"
import { PermissionNext } from "../permission/next"
import { Provenance } from "../science/provenance/store"
import { Filesystem } from "../util/filesystem"
import { VisualChannel } from "../visual/channel"
import { VisualNotes } from "../visual/notes"
import { Untrusted } from "../visual/untrusted"
import { Act, Point, actTarget, noTarget, ACT_EXAMPLE } from "./visual"
import { Tool } from "./tool"
import { Truncate } from "./truncation"
import DESCRIPTION from "./browser.txt"

/** The browser's acts: the visual tool's, and a hover (the pointer onto a target, nothing pressed). */
const BrowserAct = Act.extend({ kind: z.enum([...Act.shape.kind.options, "hover"]) })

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
  url: z.string().optional().describe("open: the http(s) address; download: the file's address (default the tab's)"),
  tab: z.string().optional().describe("a website tab id from `tabs`; default the current tab"),
  new_tab: z.boolean().optional().describe("open: in a new tab"),
  selector: z
    .string()
    .optional()
    .describe(
      "extract (default: the whole page; a table: its first table drawn), capture, act: a CSS or text selector; upload: CSS",
    ),
  ref: z
    .string()
    .regex(/^e\d+$/, "a ref is like e12, from the page's latest snapshot")
    .optional()
    .describe("act, capture, extract, upload: an element's ref from the page's latest snapshot (e.g. e12)"),
  kind: z.enum(["table", "list", "links"]).optional().describe("extract: what to take"),
  point: Point.optional(),
  act: BrowserAct.optional(),
  op: z.enum(["list", "switch", "close"]).optional().describe("tabs: default list"),
  file: z.string().optional().describe("upload: a file inside the project"),
  note: z.string().max(200).optional().describe("handover: what the person should do, shown to them"),
})
const Websites = Parameters.omit({ file: true }).extend({
  action: Parameters.shape.action.exclude(["upload", "download"]),
  url: Parameters.shape.url.describe("open: the http(s) address"),
  selector: Parameters.shape.selector.describe("extract, capture, act: a CSS or text selector"),
  ref: Parameters.shape.ref.describe("act, capture, extract: a ref from the latest snapshot (e.g. e12)"),
})
type Params = z.infer<typeof Parameters>
type Action = Params["action"]
type Refused = "denied" | "blocked" | "not answered" | "person"
type Answer = Exclude<Refused, "person">
type Metadata = {
  action: Action
  images: number
  refused?: Refused
  truncated?: boolean
  stopped?: true
  handedBack?: boolean
  note?: string
  /** What usage logging keeps of the call (BrowserTrace); without it, the input's action and host. */
  trace?: BrowserTrace.Summary
}
type Kind = "site" | "submit" | "download" | "upload"
/** A step the shell held, as it reported it. Hosts and URLs are page-controlled. */
type Held = { id: string; kind?: Kind; url?: string; host?: string; pending: Record<string, unknown> }

// What a website result carries besides its url and title, all of it inside
// the untrusted JSON.
const BODY = ["tab", "status", "signedIn", "notApproved", "data", "tabs", "closed", "done", "snapshot"] as const
// Results the person's sign-in can show in: reading one is a signed-in read.
// So is any result that carries an image or the page's snapshot (open, act,
// back, forward, reload, a tab switch, a confirmation's page).
const READS = new Set<Action>(["read", "extract", "capture"])
// Results recorded as evidence.
const SOURCES = new Set<Action>(["open", "read", "extract"])
// Actions on the page a tab shows: a refusal for an unapproved site asks first.
const ON_PAGE = new Set<Action>(["read", "extract", "act", "capture", "back", "forward", "reload"])
// Site questions one call may ask for a page that keeps moving.
const ASKS = 3
const KINDS = new Set<string>(["site", "submit", "download", "upload"])
// The fields of a held step the confirmation card shows.
const HELD_FIELDS = ["id", "kind", "url", "host", "method", "values", "file", "frame", "insecure"] as const
/** Held steps one call answers; past that the call ends with STOP. */
const MAX_CONFIRMS = 8
const STOP = `Stopped after ${MAX_CONFIRMS} confirmations in one step; act again to continue.`
const ENGINE_STOPPED = "The browser engine stopped; nothing was sent."
// The tab's last navigation was refused (by the person, or nobody answered):
// said once, never asked about again in the same breath.
const NOT_APPROVED =
  "The tab's last navigation (to `notApproved` below) was not approved, so that page was not opened; the tab shows `url`. Don't try to reach it another way: open an approved page, or ask the person."
const DECLINED = "A step the page held was declined."
const FILE_CHOOSER = "A file chooser opened and was cancelled; use `upload` with that field's selector."
// A capture (or an act's image) the shell did not take: a password or
// one-time-code field was in view.
const SIGN_IN_CAPTURE = "This is a sign-in page, so it wasn't captured. Hand over if the person needs to sign in."
// Room for the output: the generic cap less a margin for the lines around the JSON.
const OUTPUT_BYTES = Truncate.MAX_BYTES - 1024
/** How often the shell is checked while a confirmation card is open. */
export const SHELL_PROBE_MS = 5_000

const browser = {
  async execute(input: Params, ctx: Tool.Context<Metadata>) {
    const params = actTarget(input)
    validate(params)
    const action = params.action
    // Shown beside the tool's name in the chat ("Browser", then "Read").
    const title = action.charAt(0).toUpperCase() + action.slice(1)
    const turn = BrowserSites.turn(ctx)
    // Checked before anything is asked or sent.
    const file = action === "upload" ? await uploadFile(params.file!) : undefined
    const refused = (
      reason: Refused,
      head: { url?: string; title?: string } = {},
      tab?: unknown,
      note?: string,
      extra: Record<string, unknown> = {},
    ): { title: string; output: string; metadata: Metadata } => ({
      title,
      output: [
        reason === "person" ? BrowserGuard.Refusal.control : BrowserApproval.refusal(reason),
        // The person's own words: never inside the website's untrusted JSON.
        ...(note ? [personNote(note)] : []),
        Untrusted.json("website", head, { ...tabOf(tab), refused: reason, ...extra }),
      ].join("\n"),
      metadata: { action, refused: reason, images: 0 },
    })
    const engineStopped = (
      head: { url?: string; title?: string },
      tab?: unknown,
      extra: Record<string, unknown> = {},
    ) => ({
      title,
      output: [ENGINE_STOPPED, Untrusted.json("website", head, { ...tabOf(tab), stopped: true, ...extra })].join("\n"),
      metadata: { action, images: 0, stopped: true } as Metadata,
    })

    let sites = await BrowserSites.effective(ctx.sessionID, turn)
    if (action === "open") {
      // The site judged is the one the browser loads: http goes to https first.
      const target = Sites.upgraded(params.url!)
      const asked = await BrowserApproval.question(ctx, target)
      if (asked.outcome !== "allowed") return refused(asked.outcome, { url: params.url }, undefined, asked.note)
      sites = BrowserSites.including(await BrowserSites.effective(ctx.sessionID, turn), target)
    }

    const send = async (name: VisualChannel.Action, args: Record<string, unknown>) => {
      const reply = await VisualChannel.send(
        { sessionID: ctx.sessionID, directory: Instance.directory, action: name, args: { ...args, sites } },
        ctx.abort,
      )
      // Pages the person opened in this conversation's tabs (the shell names
      // them): recorded in its approvals, so later calls do not ask either.
      if (reply.kind === "ok") await personSites(ctx.sessionID, reply.result?.personSites)
      return reply
    }

    if (action === "handover") {
      // Nobody is there to sign in.
      if (BrowserApproval.unattended(ctx)) return refused("not answered")
      const note = params.note!
      // The note reaches the chat through the tool's metadata, never a harness
      // note: as the running row's title, which the chat shows.
      ctx.metadata({ title: note, metadata: { action, images: 0, note } })
      const before = await send("browser_tabs", { op: "list" })
      const start = before.kind === "ok" ? before.result : {}
      const asked = originOf(start.url)
      // Listening before the handover is sent, so a quick hand-back is not missed.
      const cancel = new AbortController()
      const waiting = VisualNotes.waitHandBack(
        ctx.sessionID,
        AbortSignal.any([ctx.abort, cancel.signal]),
        BrowserApproval.deadlines.handover,
      )
      waiting.catch(() => {})
      try {
        const sent = await send("browser_handover", { note })
        if (sent.kind !== "ok") throw new Error("The browser could not be handed over")
      } catch (error) {
        cancel.abort()
        throw error
      }
      if ((await waiting) === "timeout") {
        return {
          title,
          output: `${BrowserGuard.Refusal.handover}\n${Untrusted.json("website", head(start), {
            ...tabOf(start.tab),
            handedBack: false,
          })}`,
          metadata: { action, images: 0, handedBack: false } as Metadata,
        }
      }
      const after = await send("browser_tabs", { op: "list" })
      if (after.kind !== "ok") return refused("person")
      const tab = after.result
      // Only the site the person was asked to sign in to (the same origin) is
      // approved by the hand-back.
      if (asked && originOf(tab.url) === asked) await PermissionNext.grant(ctx.sessionID, "browser_site", [asked])
      const body: Record<string, unknown> = {}
      for (const key of BODY) if (tab[key] !== undefined) body[key] = tab[key]
      body.handedBack = true
      const fitted = fit((json) => json, head(tab), body)
      return {
        title,
        output: fitted.output,
        metadata: { action, images: 0, handedBack: true, truncated: fitted.truncated },
      }
    }

    const args = commandArgs(params)
    if (file) args.file = file
    let reply = await send(`browser_${action}` as VisualChannel.Action, args)
    if (reply.kind !== "ok") return refused("person")

    // The tab is on a site the lists do not approve (a page that moved itself
    // there, or a frame of another site): the agent's action asks first, then
    // runs again. The shell refuses before doing anything on the page.
    for (let asked = 0; ON_PAGE.has(action); asked++) {
      const moved = refusal(reply.result.refused)
      if (moved?.reason !== "unapproved") break
      // The tab stands on the site the person just refused (an older shell
      // committed it): asking again is the same question; the agent is told.
      // Any other unapproved page (a grant that ended) is asked about as itself.
      const notApproved = typeof reply.result.notApproved === "string" ? reply.result.notApproved : ""
      if (notApproved && originOf(notApproved) !== undefined && originOf(notApproved) === originOf(reply.result.url)) {
        return {
          title,
          output: [
            NOT_APPROVED,
            Untrusted.json("website", head(reply.result), {
              ...tabOf(reply.result.tab),
              notApproved: reply.result.notApproved,
              refused: "not approved",
            }),
          ].join("\n"),
          metadata: { action, images: 0 } as Metadata,
        }
      }
      if (asked === ASKS) throw new Error("The page kept moving to other sites; nothing was done on it.")
      const url = siteURL(reply.result.url, moved)
      if (!url) throw new Error("The tab is on a site the browser cannot ask about; nothing was done on it.")
      // An http page whose https failed (the shell says so): the card says the connection is insecure.
      const question = await BrowserApproval.question(ctx, url, undefined, { insecure: moved.insecure === true })
      if (question.outcome !== "allowed")
        return refused(question.outcome, head(reply.result), reply.result.tab, question.note)
      sites = BrowserSites.including(await BrowserSites.effective(ctx.sessionID, turn), url)
      reply = await send(`browser_${action}` as VisualChannel.Action, args)
      if (reply.kind !== "ok") return refused("person")
    }

    let result = reply.result
    const images = reply.images
    // The latest snapshot and the page it is of. A confirmation's result
    // without one keeps it only while the tab still shows that document (the
    // person refused, nothing loaded); never an older page's for a new one,
    // even at the same address (a form posting back, a reload).
    let snapshot = result.snapshot !== undefined ? { value: result.snapshot, page: pageKey(result) } : undefined
    const replace = (next: Record<string, unknown>) => {
      if (next.snapshot !== undefined) snapshot = { value: next.snapshot, page: pageKey(next) }
      else if (snapshot && snapshot.page !== pageKey(next)) snapshot = undefined
      result = next
    }
    // Files the shell saved under sources/ in this call, with where they came from.
    const saved: { file: string; url?: string }[] = []
    const keep = (from: Record<string, unknown>, url?: string) => {
      const files = Array.isArray(from.saved) ? from.saved : [from.saved]
      for (const file of files) if (typeof file === "string" && file) saved.push({ file, url })
    }
    // What was saved, recorded and listed, also when the call ends early.
    const savedBody = async (): Promise<Record<string, unknown>> => {
      const files = await recordSaved(ctx.sessionID, saved)
      return files.length ? { saved: files } : {}
    }
    keep(result, action === "download" ? (params.url ?? head(result).url) : undefined)

    // The steps the shell held (a new site, a submission, a download, an
    // upload): each is put to the person, in order, and answered. An answer
    // may let the page go on to hold more; at most MAX_CONFIRMS are answered.
    const lines: string[] = []
    const line = (text: string) => lines.includes(text) || lines.push(text)
    const declined: Record<string, unknown>[] = []
    // Hosts refused in this call: their later steps are refused at once.
    const refusedHere = new Map<string, Answer>()
    let firstRefusal: Answer | undefined
    // A card nobody answered: nobody is there, so the rest are not asked.
    let unanswered = false
    const confirm = async (id: string, allow: boolean, reason: string) => {
      const tab = typeof result.tab === "string" && result.tab ? result.tab : params.tab
      try {
        return await send("browser_confirm", { id, allow, reason, ...(tab ? { tab } : {}) })
      } catch (error) {
        if (ctx.abort.aborted || (await VisualChannel.probe()) !== "refused") throw error
        return "stopped" as const
      }
    }
    const ask = async (item: Held & { kind: Kind; url: string; host: string }, cancel: AbortSignal) => {
      if (item.kind === "site") {
        const question = await BrowserApproval.question(ctx, item.url, cancel, {
          insecure: item.pending.insecure === true,
        })
        if (question.outcome === "allowed")
          sites = BrowserSites.including(await BrowserSites.effective(ctx.sessionID, turn), item.url)
        return question
      }
      const outcome = async (answer: Answer, note?: string) => {
        await BrowserGuard.refuse(ctx.sessionID, item.host)
        return { outcome: answer, ...(note ? { note } : {}) }
      }
      if (BrowserApproval.unattended(ctx)) return outcome("not answered")
      const deadline = AbortSignal.timeout(BrowserApproval.deadlines.answer)
      // The upload card names the project file the backend checked, not only
      // the shell's base name.
      const confirm =
        item.kind === "upload" && file ? { ...item.pending, projectFile: await projectPath(file) } : item.pending
      try {
        await ctx.ask(
          { permission: "browser_confirm", patterns: [item.host], always: [], metadata: { confirm } },
          { signal: AbortSignal.any([deadline, cancel]) },
        )
        return { outcome: "allowed" as const }
      } catch (error) {
        if (error instanceof PermissionNext.RefusedError) return outcome("denied", error.note)
        if (error instanceof PermissionNext.BlockedError) return outcome("blocked")
        // A configured deny refuses the step; the hold is still answered.
        if (error instanceof PermissionNext.DeniedError) return outcome("denied")
        if (deadline.aborted && !ctx.abort.aborted && !cancel.aborted) return outcome("not answered")
        throw error
      }
    }

    const queue = heldSteps(result)
    let answered = 0
    while (queue.length) {
      if (answered === MAX_CONFIRMS) {
        // The rest are declined, so the shell drops them now; what those
        // answers hold in turn is declined too, within the same bound.
        line(STOP)
        for (let left = MAX_CONFIRMS; queue.length && left > 0; left--) {
          const rest = queue.shift()!
          const answer = await confirm(rest.id, false, "stopped")
          if (answer === "stopped") return engineStopped(head(result), result.tab, await savedBody())
          if (answer.kind !== "ok") return refused("person", head(result), result.tab, undefined, await savedBody())
          replace(answer.result)
          keep(result, rest.kind === "download" ? rest.url : undefined)
          queue.push(...heldSteps(result))
        }
        break
      }
      const item = queue.shift()!
      answered++
      let allow = false
      let reason: string
      if (!item.kind || !item.url || !item.host || (item.kind === "site" && !canAsk(item.url))) {
        // Nothing the person could be asked about.
        reason = "declined"
        line(DECLINED)
      } else {
        const host = hostKey(item.host)
        let outcome: BrowserApproval.Outcome
        let note: string | undefined
        const earlier = refusedHere.get(host)
        if (earlier) outcome = earlier
        // Refused for this call only: nobody was asked about this host.
        else if (unanswered) outcome = "not answered"
        else {
          const watch = watchShell()
          try {
            const answer = await ask(item as Held & { kind: Kind; url: string; host: string }, watch.signal)
            outcome = answer.outcome
            note = answer.note
          } catch (error) {
            if (watch.signal.aborted && !ctx.abort.aborted)
              return engineStopped(head(result), result.tab, await savedBody())
            throw error
          } finally {
            watch.stop()
          }
        }
        if (outcome === "allowed") {
          allow = true
          reason = "allowed"
        } else {
          reason = outcome
          refusedHere.set(host, outcome)
          if (outcome === "not answered" && !earlier) unanswered = true
          firstRefusal ??= outcome
          line(BrowserApproval.refusal(outcome))
          // The person's own words: a line of their own, outside the website's JSON.
          if (note) lines.push(personNote(note))
          declined.push({ kind: item.kind, host: item.host, refused: outcome })
        }
      }
      const answer = await confirm(item.id, allow, reason)
      if (answer === "stopped") return engineStopped(head(result), result.tab, await savedBody())
      if (answer.kind !== "ok") return refused("person", head(result), result.tab, undefined, await savedBody())
      replace(answer.result)
      keep(result, item.kind === "download" ? item.url : undefined)
      queue.push(...heldSteps(result))
    }

    // The gate's one refusal shape: a blocked site.
    const gate = refusal(result.refused)
    if (gate?.reason === "blocked") {
      await BrowserGuard.refuse(ctx.sessionID, gate.host)
      return refused("blocked", head(result), result.tab, undefined, await savedBody())
    }
    if (gate) {
      await savedBody()
      throw new Error("The tab is on a site that is not approved; nothing was done on it.")
    }

    if (snapshot && result.snapshot === undefined) result = { ...result, snapshot: snapshot.value }
    // A download is named by the file's address; the tab (its page, its
    // snapshot) only when the file is the one it shows.
    const fetched = action === "download" ? downloadedFrom(params.url, result) : undefined
    if (fetched?.fromTab === false) {
      const { tab: _tab, title: _title, status: _status, signedIn: _signedIn, snapshot: _snapshot, ...rest } = result
      result = { ...rest, url: fetched.url }
    }
    const shown = head(result)
    // A read, an extract, an image or a snapshot of a page where the person is signed in.
    const sawPage = READS.has(action) || images.length > 0 || result.snapshot !== undefined
    if (result.signedIn === true && sawPage) await BrowserGuard.markSignedInRead(ctx.sessionID)
    const source = SOURCES.has(action) && shown.url ? await evidence(ctx.sessionID, shown.url, shown.title) : undefined
    const files = await recordSaved(ctx.sessionID, saved)

    const body: Record<string, unknown> = {}
    for (const key of BODY) if (result[key] !== undefined) body[key] = result[key]
    if (source) body.evidence = source
    if (files.length) body.saved = files
    if (declined.length) body.declined = declined
    // The shell cancels a file chooser a click opens.
    if (result.fileChooser === true)
      line(
        VisualChannel.websitesOnly()
          ? "The file chooser was cancelled. File transfers are unavailable on this desktop."
          : FILE_CHOOSER,
      )
    if (typeof result.notApproved === "string" && result.notApproved) lines.unshift(NOT_APPROVED)
    if (result.notCaptured === true) lines.unshift(SIGN_IN_CAPTURE)
    // Usage logging keeps the action, the site's host and the agent's own
    // search: an open's search address, or text typed into a search field.
    const trace = BrowserTrace.fromInput(params)
    const host = shown.url ? URL.parse(shown.url)?.hostname : undefined
    if (host) trace.host = host
    const typed =
      params.act?.kind === "type" ? params.act.text : params.act?.kind === "set" ? params.act.value : undefined
    if (result.searchField === true && typeof typed === "string" && typed.trim())
      trace.search_terms = typed.trim().slice(0, 200)
    if (ctx.callID) BrowserTrace.remember(ctx.callID, trace)
    const metadata: Metadata = {
      action,
      images: images.length,
      trace,
      ...(firstRefusal ? { refused: firstRefusal } : {}),
    }
    const fitted = fit((json) => [...lines, json].join("\n"), shown, body)
    return {
      title,
      output: fitted.output,
      // Set, so the generic truncation never cuts the JSON line.
      metadata: { ...metadata, truncated: fitted.truncated },
      attachments: images.map((image) => ({
        id: Identifier.ascending("part"),
        sessionID: ctx.sessionID,
        messageID: ctx.messageID,
        type: "file" as const,
        mime: image.mime,
        url: `data:${image.mime};base64,${image.data}`,
      })),
    }
  },
}

export const BrowserTool = Tool.define<typeof Parameters | typeof Websites, Metadata>("browser", async () => ({
  description:
    DESCRIPTION +
    (VisualChannel.websitesOnly()
      ? "\n- This desktop supports websites only. Stop if the task requires a browser file transfer."
      : "\n- File transfers require approval. The download action saves a URL or the current page to sources/ with an evidence id. The upload action attaches a project file using a ref or CSS selector."),
  parameters: VisualChannel.websitesOnly() ? Websites : Parameters,
  execute: browser.execute,
}))

/** The held steps a shell result carries; one without an id cannot be answered. */
function heldSteps(result: Record<string, unknown>): Held[] {
  if (!Array.isArray(result.pending)) return []
  const out: Held[] = []
  for (const value of result.pending) {
    if (!value || typeof value !== "object") continue
    const raw = value as Record<string, unknown>
    if (typeof raw.id !== "string" || !raw.id) continue
    const pending: Record<string, unknown> = {}
    for (const key of HELD_FIELDS) if (raw[key] !== undefined) pending[key] = raw[key]
    out.push({
      id: raw.id,
      ...(typeof raw.kind === "string" && KINDS.has(raw.kind) ? { kind: raw.kind as Kind } : {}),
      ...(typeof raw.url === "string" && raw.url ? { url: raw.url } : {}),
      ...(typeof raw.host === "string" && raw.host ? { host: raw.host } : {}),
      pending,
    })
  }
  return out
}

/** Checks the shell while a card is open: a shell that went away aborts the signal. */
function watchShell() {
  const gone = new AbortController()
  let stopped = false
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = () => {
    timer = setTimeout(async () => {
      const state = await VisualChannel.probe()
      if (stopped) return
      failures = state === "failed" ? failures + 1 : 0
      // A refused connection, or two failed checks in a row.
      if (state === "refused" || failures >= 2) gone.abort(new Error(ENGINE_STOPPED))
      else schedule()
    }, SHELL_PROBE_MS)
  }
  schedule()
  return {
    signal: gone.signal,
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}

/** A site the person can be asked about: a public http(s) name, never a
 * local address or an IP literal (the shell refuses those anyway). */
function canAsk(url: string) {
  try {
    Sites.storable(Sites.origin(url))
    return true
  } catch {
    return false
  }
}

function hostKey(host: string) {
  const name = host.toLowerCase()
  return name.endsWith(".") ? name.slice(0, -1) : name
}

/** The canonical origin of an http(s) address, or undefined. */
function originOf(url: unknown) {
  if (typeof url !== "string") return undefined
  try {
    return Sites.origin(url)
  } catch {
    return undefined
  }
}

function personNote(note: string) {
  return `The person's note: ${note}`
}

/** A project file as the person reads it: relative to the project, with `/`. */
async function projectPath(file: string) {
  const root = (await Filesystem.canonical(Instance.directory)) ?? path.resolve(Instance.directory)
  return path.relative(root, file).split(path.sep).join("/")
}

function tabOf(tab: unknown) {
  return typeof tab === "string" && tab ? { tab } : {}
}

/**
 * The files the shell saved, recorded as sources when they are inside the
 * project's sources/ folder; anything else it names is left out.
 */
async function recordSaved(sessionID: string, saved: { file: string; url?: string }[]) {
  if (!saved.length) return []
  const root = (await Filesystem.canonical(Instance.directory)) ?? path.resolve(Instance.directory)
  const sources = path.join(root, "sources")
  const out: { path: string; evidence: string }[] = []
  const seen = new Set<string>()
  for (const entry of saved) {
    if (!path.isAbsolute(entry.file)) continue
    const canonical = await Filesystem.canonical(entry.file)
    if (!canonical || canonical === sources || !Filesystem.contains(sources, canonical) || seen.has(canonical)) continue
    // Only a file that is there: a path the shell names but never wrote is left out.
    if (!(await fs.stat(canonical).catch(() => undefined))?.isFile()) continue
    seen.add(canonical)
    const relative = path.relative(root, canonical).split(path.sep).join("/")
    const url = (() => {
      if (!entry.url) return undefined
      try {
        return Sites.evidenceURL(entry.url)
      } catch {
        return undefined
      }
    })()
    const node = await Provenance.recordOwned(
      { projectID: Instance.project.id, directory: Instance.directory },
      {
        kind: "source",
        label: relative,
        meta: { path: canonical, ...(url ? { url } : {}), at: new Date().toISOString(), sessionID, via: "browser" },
      },
    )
    out.push({ path: relative, evidence: node.id })
  }
  return out
}

/** The project file an upload names, canonical; refused before anything is asked. */
async function uploadFile(file: string) {
  const resolved = path.resolve(Instance.directory, file)
  if (
    !Filesystem.contains(Instance.directory, resolved) ||
    !(await Filesystem.containsCanonical(Instance.directory, resolved))
  ) {
    throw new Error("The upload file must be inside the project folder")
  }
  const canonical = (await Filesystem.canonical(resolved))!
  const root = (await Filesystem.canonical(Instance.directory))!
  const hidden = (base: string, target: string) =>
    path
      .relative(base, target)
      .split(path.sep)
      .some((segment) => segment.startsWith("."))
  if (hidden(Instance.directory, resolved) || hidden(root, canonical)) {
    throw new Error("The upload file cannot be in or under a hidden (dot) folder or have a dot-prefixed name")
  }
  RunPaths.assert(canonical, "read")
  if (await SignInStorage.contains(resolved)) {
    throw new Error("The upload file cannot be in private sign-in storage")
  }
  const stat = await fs.stat(canonical).catch(() => undefined)
  if (!stat?.isFile()) throw new Error("The upload file must be an existing file")
  return canonical
}

/**
 * The output with its JSON under the cap. Over it, the largest string or
 * list inside `data` is halved until the whole fits, and `truncated: true`
 * says so; the JSON stays whole.
 */
function fit(
  wrap: (json: string) => string,
  shown: { url?: string; title?: string },
  body: Record<string, unknown>,
): { output: string; truncated: boolean } {
  const render = (value: Record<string, unknown>) => wrap(Untrusted.json("website", shown, value))
  const first = render(body)
  if (Buffer.byteLength(first) <= OUTPUT_BYTES) return { output: first, truncated: false }
  // The page's data is what was asked for: the snapshot gives way to it first.
  if (body.data !== undefined && body.snapshot !== undefined) {
    const { snapshot: _snapshot, ...rest } = body
    const without = { ...rest, snapshotOmitted: true }
    const output = render(without)
    if (Buffer.byteLength(output) <= OUTPUT_BYTES) return { output, truncated: true }
    body = without
  }
  const current: Record<string, unknown> = { ...body, data: structuredClone(body.data), truncated: true }
  for (let round = 0; round < 200; round++) {
    const output = render(current)
    if (Buffer.byteLength(output) <= OUTPUT_BYTES) return { output, truncated: true }
    const shrunk = halveLargest(current, "data")
    if (!shrunk) break
  }
  const { data: _data, ...rest } = current
  return { output: render({ ...rest, dataTooLarge: true }), truncated: true }
}

/** Halves the largest string or list at or under `holder[key]`; false when nothing is left to cut. */
function halveLargest(holder: Record<string, unknown> | unknown[], key: string | number): boolean {
  let best: { parent: Record<string, unknown> | unknown[]; key: string | number; size: number } | undefined
  const visit = (parent: Record<string, unknown> | unknown[], at: string | number) => {
    const value = (parent as Record<string | number, unknown>)[at]
    const size = typeof value === "string" ? value.length : JSON.stringify(value ?? null).length
    if ((typeof value === "string" || Array.isArray(value)) && size > 2 && (!best || size > best.size)) {
      best = { parent, key: at, size }
    }
    if (Array.isArray(value)) value.forEach((_, index) => visit(value, index))
    else if (value && typeof value === "object")
      for (const child of Object.keys(value)) visit(value as Record<string, unknown>, child)
  }
  visit(holder, key)
  if (!best) return false
  const target = best.parent as Record<string | number, unknown>
  const value = target[best.key] as string | unknown[]
  target[best.key] = value.slice(0, Math.floor(value.length / 2))
  return true
}

/** The shell's arguments for one command; `sites` is added on send. */
function commandArgs(params: Params) {
  const args: Record<string, unknown> = {}
  if (params.url !== undefined) args.url = params.url
  if (params.tab !== undefined) args.tab = params.tab
  if (params.new_tab !== undefined) args.newTab = params.new_tab
  if (params.selector !== undefined) args.selector = params.selector
  // A ref is a selector the page's own snapshot resolves (findAll's `ref=`).
  if (params.ref !== undefined) args.selector = `ref=${params.ref}`
  if (params.kind !== undefined) args.kind = params.kind
  if (params.point !== undefined) args.point = params.point
  if (params.act !== undefined) args.act = params.act
  if (params.op !== undefined) args.op = params.op
  return args
}

/** The address a download took its file from, and whether that is the page its tab shows (fragments aside). */
function downloadedFrom(url: string | undefined, result: Record<string, unknown>) {
  const page = typeof result.url === "string" ? result.url : undefined
  if (url === undefined) return { url: page, fromTab: true }
  const bare = (value: string) => value.split("#")[0]
  return { url, fromTab: page !== undefined && bare(url) === bare(page) }
}

function head(result: Record<string, unknown>) {
  return {
    ...(typeof result.url === "string" && result.url ? { url: result.url } : {}),
    ...(typeof result.title === "string" ? { title: result.title } : {}),
  }
}

type Refusal = { reason: string; host: string; origin?: string; insecure?: boolean }

function refusal(value: unknown): Refusal | undefined {
  if (!value || typeof value !== "object") return
  const { reason, host, origin, insecure } = value as {
    reason?: unknown
    host?: unknown
    origin?: unknown
    insecure?: unknown
  }
  if (typeof reason !== "string" || typeof host !== "string" || !host) return
  return {
    reason,
    host,
    ...(typeof origin === "string" && origin ? { origin } : {}),
    ...(insecure === true ? { insecure: true } : {}),
  }
}

/** The document a result is of, for matching a snapshot to it: its address
 * without the fragment, and the shell's count of the tab's main-frame loads
 * (a new document at the same address is another page). */
function pageKey(result: Record<string, unknown>): string {
  const url = typeof result.url === "string" ? result.url.replace(/#.*$/, "") : ""
  return typeof result.document === "number" ? `${result.document} ${url}` : url
}

/** The address to ask about for a refused page: the tab's own URL when the
 * refusal is for the tab's site, else the refused page's origin (a frame's
 * own scheme and port). A shell that names no origin falls back to the host
 * on the tab's scheme. Undefined when nothing names an http(s) site. */
function siteURL(current: unknown, refused: Refusal): string | undefined {
  const origin = (value: string) => {
    try {
      return Sites.origin(value)
    } catch {
      return undefined
    }
  }
  const page = typeof current === "string" ? URL.parse(current) : null
  const scheme = page?.protocol === "http:" ? "http:" : "https:"
  const site = refused.origin ? origin(refused.origin) : origin(`${scheme}//${refused.host}/`)
  if (!site) return undefined
  if (page && origin(page.href) === site) return page.href
  return `${site}/`
}

/** Records the page as a source in the task record; returns its id. */
// The https origins the shell says the person opened in the conversation's
// tabs, each a storable origin, granted for the conversation.
async function personSites(sessionID: string, value: unknown) {
  if (!Array.isArray(value)) return
  const origins = value.flatMap((entry) => {
    if (typeof entry !== "string" || !entry.startsWith("https://")) return []
    try {
      return Sites.storable(entry) === entry ? [entry] : []
    } catch {
      return []
    }
  })
  if (origins.length > 0) await PermissionNext.grant(sessionID, "browser_site", origins)
}

async function evidence(sessionID: string, url: string, title: string | undefined) {
  const recorded = (() => {
    try {
      return Sites.evidenceURL(url)
    } catch {
      return undefined
    }
  })()
  if (!recorded) return
  const node = await Provenance.recordOwned(
    { projectID: Instance.project.id, directory: Instance.directory },
    {
      kind: "source",
      label: recorded,
      meta: { url: recorded, title, at: new Date().toISOString(), sessionID, via: "browser" },
    },
  )
  return node.id
}

function validate(params: Params) {
  const fail = (message: string): never => {
    throw new Error(message)
  }
  const action = params.action
  if ([params.ref, params.selector, params.point].filter((target) => target !== undefined).length > 1)
    fail("Give one target: `ref`, `selector` or `point`, not two: input goes to one target.")
  if (action === "download" && params.url !== undefined) {
    try {
      Sites.origin(params.url)
    } catch {
      fail("browser download needs `url` as an http(s) address")
    }
  }
  if (action === "upload") {
    if (!params.selector && !params.ref) fail("browser upload needs `ref` or `selector`: the file field")
    if (!params.file) fail("browser upload needs `file`: a file inside the project")
  }
  if (action === "handover" && !params.note?.trim()) fail("browser handover needs `note`: what the person should do")
  if (action === "open") {
    if (!params.url) fail("browser open needs `url`")
    try {
      Sites.origin(params.url!)
    } catch {
      fail("browser open needs `url` as an http(s) address")
    }
  }
  if (action === "extract") {
    if (!params.kind) fail("browser extract needs `kind`: table, list or links")
  }
  if (action === "act") {
    const act = params.act ?? fail("browser act needs `act`")
    const target = !!params.selector || !!params.point || !!params.ref
    if (act.kind === "type" && !act.text) fail("act `type` needs `text`")
    if (act.kind === "key" && !act.key) fail("act `key` needs `key`")
    if (act.kind === "set" && ((!params.selector && !params.ref) || act.value === undefined))
      fail("act `set` needs `ref` or `selector` (beside `act`) and `act.value`")
    if (act.kind === "drag" && (!target || (!act.to?.selector && !act.to?.point))) {
      fail(`act \`drag\` needs a source \`selector\` or \`point\` beside \`act\`, and \`act.to\`, e.g. ${ACT_EXAMPLE}`)
    }
    if ((act.kind === "click" || act.kind === "dblclick" || act.kind === "hover") && !target)
      fail(noTarget(act.kind, "a `ref`, `selector` or `point`"))
  }
  if (action === "tabs" && (params.op === "switch" || params.op === "close") && !params.tab) {
    fail(`browser tabs ${params.op} needs \`tab\``)
  }
}
