import type { Tool } from "@/tool/tool"
import { MessageV2 } from "@/session/message-v2"
import { SessionLoopState } from "@/session/loop-state"
import { PermissionNext } from "@/permission/next"
import { BrowserSettings } from "@/settings/browser"
import { Network } from "@/settings/network"
import { Context } from "@/util/context"
import { BrowserGuard } from "./guard"
import { Sites } from "./sites"

// The sites the browser may use right now in one conversation: the browser's
// own approved list and blocks (Customize → Browser), plus what the person
// approved in this conversation and in this turn.
export namespace BrowserSites {
  /** This turn: the id of the last user message the person wrote. Harness
   * continuations (synthetic user messages) do not start a turn. */
  export function turn(ctx: Pick<Tool.Context, "messages">): string {
    const real = ctx.messages.findLast((message) => SessionLoopState.external(message))
    // A history with no message the person wrote (a resumed or compacted
    // session whose prompt carrier is synthetic) falls back to its last user
    // message, then to "": a turn grant then lasts until the next real
    // message, never longer.
    return real?.info.id ?? ctx.messages.findLast((message) => message.info.role === "user")?.info.id ?? ""
  }

  /** The lists every browser command carries. */
  export async function effective(sessionID: string, turn?: string): Promise<Sites.Lists> {
    const blocked = (await Network.get()).blocked
    const lists = Sites.fromSettings(await BrowserSettings.get(), blocked)
    // Grants live in the project instance; outside one there are none.
    const granted = await PermissionNext.grants(sessionID, "browser_site", turn).catch((error) => {
      if (error instanceof Context.NotFound) return []
      throw error
    })
    const origins = new Set(lists.origins)
    const domains = new Set(lists.domains)
    for (const pattern of granted) {
      if (pattern.includes("://*.")) domains.add(pattern.replace("://*.", "://"))
      else origins.add(pattern)
    }
    return { origins: [...origins], domains: [...domains], blocked }
  }

  /** The lists with one more exact site, for a call the person allowed once. */
  export function including(lists: Sites.Lists, url: string): Sites.Lists {
    if (Sites.matches(url, lists) === "approved") return lists
    return { ...lists, origins: [...lists.origins, Sites.origin(url)] }
  }
}

// The site question: asked before the agent takes a website tab to a site
// the lists do not approve. Every refusal is recorded for the conversation,
// so web fetch refuses that host too.
export namespace BrowserApproval {
  /** How long a site question waits for the person. */
  export const ANSWER_MS = 5 * 60_000
  /** How long a handover waits for the person to hand the browser back. */
  export const HANDOVER_MS = 10 * 60_000
  /**
   * The deadlines in force: ANSWER_MS and HANDOVER_MS. Tests shorten them to
   * run on real time (fake timers stalled on CI's runner); nothing else does.
   */
  export const deadlines = { answer: ANSWER_MS, handover: HANDOVER_MS }

  export type Outcome = "allowed" | "denied" | "blocked" | "not answered"

  const LOCAL = "The browser does not open local addresses or IP literals; nothing was asked."

  /** Whether nobody is there to answer: an autonomous run, whether or not
   * the unattended harness unit is switched on (a safety floor). */
  export function unattended(ctx: Pick<Tool.Context, "extra">): boolean {
    return MessageV2.resolveDelegationSettings(ctx.extra?.delegationSettings).autonomy === "autonomous"
  }

  /** The text the agent gets for a refusal. */
  export function refusal(outcome: Exclude<Outcome, "allowed">): string {
    if (outcome === "blocked") return BrowserGuard.Refusal.blocked
    if (outcome === "not answered") return BrowserGuard.Refusal.unanswered
    return BrowserGuard.Refusal.denied
  }

  export async function site(ctx: Tool.Context, url: string): Promise<Outcome> {
    return (await question(ctx, url)).outcome
  }

  /** The site question, with the note the person sent when refusing. A
   * `cancel` signal (an engine that stopped) withdraws the card; that abort
   * is rethrown, as the tool call's own is. */
  export async function question(
    ctx: Tool.Context,
    url: string,
    cancel?: AbortSignal,
    /** `insecure`: an http site whose https failed (the card says so). */
    options: { insecure?: boolean } = {},
  ): Promise<{ outcome: Outcome; note?: string }> {
    const origin = Sites.origin(url)
    const host = new URL(origin).hostname
    // Only a public name can be approved or blocked: a local address or an IP
    // literal is refused before anything is asked (the shell never opens one).
    try {
      Sites.storable(origin)
    } catch {
      throw new Error(LOCAL)
    }
    const turn = BrowserSites.turn(ctx)
    const refuse = async (outcome: Exclude<Outcome, "allowed">, note?: string) => {
      await BrowserGuard.refuse(ctx.sessionID, host)
      return { outcome, ...(note ? { note } : {}) }
    }
    const state = Sites.matches(url, await BrowserSites.effective(ctx.sessionID, turn))
    if (state === "blocked") return refuse("blocked")
    if (state === "approved") return { outcome: "allowed" }
    if (unattended(ctx)) return refuse("not answered")
    const offer = Sites.subdomainOffer(host)
    // The address as the prompt shows it: the real host, no credentials.
    const shown = new URL(url)
    shown.username = ""
    shown.password = ""
    shown.hostname = host
    const deadline = AbortSignal.timeout(deadlines.answer)
    try {
      await ctx.ask(
        {
          permission: "browser_site",
          patterns: [origin],
          always: offer ? [origin, `*.${offer}`] : [origin],
          metadata: {
            browser: {
              url: shown.href,
              origin,
              host,
              turn,
              ...(offer ? { subdomains: offer } : {}),
              ...(options.insecure && shown.protocol === "http:" ? { insecure: true } : {}),
            },
          },
        },
        { signal: cancel ? AbortSignal.any([deadline, cancel]) : deadline },
      )
      return { outcome: "allowed" }
    } catch (error) {
      if (error instanceof PermissionNext.BlockedError) return refuse("blocked")
      if (error instanceof PermissionNext.RefusedError) return refuse("denied", error.note)
      // A configured deny refuses the site like the person's own refusal.
      if (error instanceof PermissionNext.DeniedError) return refuse("denied")
      if (deadline.aborted && !ctx.abort.aborted && !cancel?.aborted) return refuse("not answered")
      throw error
    }
  }
}
