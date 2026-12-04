import { createEffect, createMemo, on, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { OpenScienceClient } from "@synsci/sdk/v2/client"
import { IconX } from "@/atlas/shared/Icon"
import { bridgeError, siteOrigin, type VisualLink } from "./bridge"

/** The sites whose links from visuals open without the bar (Settings > Browser `linkSites`). */
export interface LinkSites {
  list(): Promise<string[]>
  add(origin: string): Promise<void>
}

/** `linkSites` through the server's browser settings. The settings are replaced whole, so each add reads them first. */
export function browserLinkSites(
  settings: () => Pick<OpenScienceClient["settings"]["browser"], "get" | "set">,
): LinkSites {
  const read = async () => {
    const result = await settings().get()
    if (!result.data) throw new Error("The browser settings could not be read")
    return result.data.state
  }
  return {
    list: async () => (await read()).linkSites,
    async add(origin) {
      // The server replaces the settings whole: what is sent is what was just
      // read plus this origin. A change made elsewhere between the two is lost
      // (last write wins; accepted for this one-click add).
      const state = await read()
      if (state.linkSites.includes(origin)) return
      const result = await settings().set({ ...state, linkSites: [...state.linkSites, origin] })
      if (result.data) return
      const message = result.error?.errors?.[0]?.message
      throw new Error(typeof message === "string" ? message : "This site could not be saved")
    },
  }
}

/**
 * The address as the browser parses it, so the host shown is the one it will
 * load (backslashes, missing slashes and look-alike letters included; the
 * host in punycode). Everything but the host is marked. Undefined when it
 * does not parse.
 */
function parts(url: string) {
  const parsed = (() => {
    try {
      return new URL(url)
    } catch {
      return undefined
    }
  })()
  if (!parsed) return undefined
  const credentials = parsed.username || parsed.password
  return {
    scheme: `${parsed.protocol}//`,
    userinfo: credentials ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@` : "",
    host: parsed.host,
    rest: `${parsed.pathname}${parsed.search}${parsed.hash}`,
  }
}

/**
 * The bar for an outside link a visual opened. The person's own click on a
 * site they chose to always open goes straight to a website tab (only where
 * this pane may act on its own, `auto`); a link the agent's act clicked always
 * shows the bar.
 */
export function LinkBar(props: {
  link: VisualLink
  sites: LinkSites
  auto: boolean
  open(url: string): Promise<void>
  dismiss(): void
}): JSX.Element {
  const [bar, setBar] = createStore<{ shown: boolean; busy: boolean; error?: string }>({ shown: false, busy: false })
  // The link already opened on its own: never twice.
  let tried: string | undefined
  let check = 0

  createEffect(
    on([() => props.link.url, () => props.link.agent, () => props.auto], ([url, agent, auto]) => {
      const id = ++check
      setBar({ shown: false, busy: false, error: undefined })
      const origin = siteOrigin(url)
      if (agent || !auto || !origin || tried === url) return setBar("shown", true)
      props.sites
        .list()
        .then((sites) => {
          if (id !== check) return
          if (!sites.includes(origin)) return setBar("shown", true)
          tried = url
          return props.open(url).catch((error) => {
            if (id === check) setBar({ shown: true, error: bridgeError(error) })
          })
        })
        .catch(() => {
          if (id === check) setBar("shown", true)
        })
    }),
  )

  const run = async (always: boolean) => {
    const url = props.link.url
    setBar({ busy: true, error: undefined })
    const failed = await (async () => {
      if (always) {
        const origin = siteOrigin(url)
        if (!origin) return "Only http and https sites can be remembered"
        const saved = await props.sites.add(origin).then(
          () => undefined,
          (error: unknown) => `Couldn’t remember this site: ${bridgeError(error)}`,
        )
        if (saved) return saved
      }
      return props.open(url).then(
        () => undefined,
        (error: unknown) => bridgeError(error),
      )
    })()
    if (props.link.url === url) setBar({ busy: false, error: failed })
  }

  const address = createMemo(() => parts(props.link.url))

  return (
    <Show when={bar.shown}>
      <div class="visual-pane__link" data-component="link-bar">
        <span class="visual-pane__link-label">
          {props.link.agent ? "The agent clicked a link in the visual" : "Link from the visual"}
        </span>
        <Show
          when={address()}
          fallback={
            <span class="visual-pane__link-address" data-slot="link-address">
              {props.link.url}
            </span>
          }
        >
          {(shown) => (
            <span class="visual-pane__link-address" data-slot="link-address">
              {shown().scheme}
              <Show when={shown().userinfo}>
                <mark>{shown().userinfo}</mark>
              </Show>
              <strong>{shown().host}</strong>
              <Show when={shown().rest}>
                <mark>{shown().rest}</mark>
              </Show>
            </span>
          )}
        </Show>
        {/* An address that does not parse is not opened. */}
        <Show when={address()}>
          <button type="button" class="visual-pane__button" disabled={bar.busy} onClick={() => void run(false)}>
            Open
          </button>
          <button type="button" class="visual-pane__button" disabled={bar.busy} onClick={() => void run(true)}>
            Always open this site
          </button>
        </Show>
        <button type="button" class="visual-pane__tab-close" aria-label="Dismiss link" onClick={() => props.dismiss()}>
          <IconX size={12} strokeWidth={1.5} />
        </button>
        <Show when={bar.error}>
          {(error) => (
            <p class="visual-pane__link-error" role="alert">
              {error()}
            </p>
          )}
        </Show>
      </div>
    </Show>
  )
}
