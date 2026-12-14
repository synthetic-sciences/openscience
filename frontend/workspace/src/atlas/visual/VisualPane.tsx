import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import {
  IconArrowRight,
  IconArtifact,
  IconCheckCircle,
  IconChevronDown,
  IconDownload,
  IconPlus,
  IconSearch,
  IconFolder,
  IconSettings,
  IconActivity,
  IconVisual,
  IconX,
} from "@/atlas/shared/Icon"
import {
  bridgeError,
  profileLabel,
  clearOfHandles,
  resizing,
  atOnce,
  occluder,
  describeOccluder,
  OCCLUDE_SETTLE_MS,
  type ReportTrace,
  paneHandles,
  relativeToProject,
  scaledRect,
  siteOrigin,
  visualLabel,
  webLabel,
  type PersonDownload,
  type VisualAction,
  type VisualBridge,
  type VisualExportKind,
  type VisualReport,
  type VisualState,
  type WebAction,
} from "./bridge"
import { LinkBar, type LinkSites } from "./LinkBar"
import { BrowserMenu } from "./BrowserMenu"
import { BrowserLibrary, hasLibrary } from "./BrowserLibrary"
import { BROWSER_PRIVACY } from "./browser-settings"
import { BrowserDownloads } from "./BrowserDownloads"
import { FindBar } from "./FindBar"
import { WebChrome } from "./WebChrome"
import { createReading, WebReading } from "./WebReading"
import type { dict as en } from "@/i18n/en"
import "./VisualPane.css"

/** The pane's translated copy, keyed as in the workspace dictionaries. */
export type PaneKey = Extract<
  keyof typeof en,
  `visual.empty.${string}` | `visual.control.${string}` | `visual.notice.${string}`
>
const ENGLISH: Record<PaneKey, string> = {
  "visual.empty.search": "Search Google or enter a URL",
  "visual.empty.openWebsite": "Open a website",
  "visual.empty.webOff": "Web browsing is off, so the agent cannot use websites. Its visuals still show here.",
  "visual.empty.settings": "Customize → Browser",
  "visual.control.handBack": "Hand back",
  "visual.control.handBackContinue": "Hand back and continue",
  "visual.control.continueMessage": "Continue.",
  "visual.control.continueFailed": "Handed back, but the message could not be sent. Send it from the composer.",
  "visual.control.continueUnnoted":
    "Handed back, but the agent could not be told. Ask it to continue from the composer.",
  "visual.control.tabs": "All tabs",
  "visual.control.saved": "Saved",
  "visual.control.zoom": "Page zoom",
  "visual.control.closeZoom": "Close zoom",
  "visual.control.zoomIn": "Zoom in",
  "visual.control.zoomOut": "Zoom out",
  "visual.control.actualSize": "Actual size",
  "visual.control.find": "Find in page",
  "visual.control.previous": "Previous match",
  "visual.control.next": "Next match",
  "visual.control.closeFind": "Close find",
  "visual.control.noMatch": "No match",
  "visual.control.unavailable": "Unavailable",
  "visual.control.retry": "Try again",
  "visual.control.failed": "Page couldn’t load",
  "visual.control.takeOver": "Take over",
  "visual.control.inControl": "You're in control",
  "visual.control.agentDriving": "Agent driving",
  "visual.control.agentIdle": "Agent idle",
  "visual.control.waiting": "Waiting for your approval to open {{origin}} — answer in the conversation",
  "visual.control.waitingSubmit": "Waiting for your approval to send a form to {{origin}} — answer in the conversation",
  "visual.notice.privacy": BROWSER_PRIVACY,
  "visual.notice.dismiss": "Dismiss",
}

interface ExportItem {
  kind: VisualExportKind
  label: string
  saved: (path: string) => string
  failed: string
}

const figure = (kind: VisualExportKind, label: string): ExportItem => ({
  kind,
  label,
  saved: (path) => `Saved ${label} to ${path}`,
  failed: `Couldn’t export ${label}`,
})

const VISUAL_EXPORTS: ExportItem[] = [
  figure("png", "PNG"),
  figure("svg", "SVG"),
  figure("webm", "WebM video"),
  figure("offline", "Offline copy"),
]

const WEB_EXPORTS: ExportItem[] = [
  {
    kind: "capture",
    label: "Save a capture",
    saved: (path) => `Saved the capture to ${path}`,
    failed: "Couldn’t save a capture",
  },
  {
    kind: "download",
    label: "Download this file",
    saved: (path) => `Saved the file to ${path}`,
    failed: "Couldn’t download this file",
  },
]

const MAX_DOWNLOAD_MB = 200

function downloadLine(download: PersonDownload) {
  if (download.ok) return `Downloaded to ${download.path ?? "your Downloads folder"}`
  if (download.error === "size") return `Couldn’t download the file: it is larger than ${MAX_DOWNLOAD_MB} MB`
  // A download the page started after the agent drove it, with no click or key of the person's since.
  if (download.error === "unconfirmed") return "The page started a download. Take over to download it yourself."
  return `Couldn’t download the file: ${download.error ?? "it did not finish"}`
}

/**
 * The Browser tab: the conversation's visuals and website tabs, which the
 * desktop shell draws as a native view over the placeholder below, with the
 * chrome around it. The pane reports where the placeholder is and whether
 * anything of the workspace covers it.
 */
export function VisualPane(props: {
  bridge: VisualBridge
  sessionID: string
  projectID?: string
  directory?: string
  active: boolean
  /** The sites whose links from visuals open without the link bar. */
  sites: LinkSites
  /** Whether "Web browsing" is on in Customize → Browser; the empty pane says so when it is off. */
  webBrowsing?: () => Promise<boolean>
  /** Opens Customize → Browser. */
  openSettings?: () => void
  /** The workspace's translator; English without one. */
  t?: (key: PaneKey) => string
  /** The conversation is running a turn. */
  working?: boolean
  /**
   * Sends the conversation the person's message `text` through the composer's
   * normal send path; false when it could not. Offers "Hand back and continue".
   */
  quote?: (text: string) => boolean
  send?: (text: string) => boolean
  /**
   * The privacy notice shown the first time the agent uses the browser:
   * whether it was dismissed (on this machine), and dismissing it for good.
   */
  notice?: { dismissed: () => Promise<boolean>; dismiss: () => Promise<void> }
}): JSX.Element {
  const [pane, setPane] = createStore<{
    state?: VisualState
    message?: string
    /** The person's last download: its line, and the website tab it shows on. */
    download?: { line: string; tab?: string }
    /** "Web browsing" is off in Customize → Browser. */
    webOff?: boolean
    /** A tab the person just opened: its address bar takes focus. */
    focusTab?: string
    showSaved?: boolean
    showDownloads?: boolean
    opening?: boolean
    finding?: string
    findCount?: VisualState["find"]
  }>({})
  const reading = createReading()
  const text = (key: PaneKey) => props.t?.(key) ?? ENGLISH[key]
  // The privacy notice: asked about once, when the agent first runs a browser command here.
  const [notice, setNotice] = createSignal(false)
  let noticeAsked = false
  createEffect(
    on(
      () => pane.state?.busy,
      (busy) => {
        if (noticeAsked || !props.notice || typeof busy !== "string" || !busy.startsWith("browser_")) return
        noticeAsked = true
        props.notice
          .dismissed()
          .then((dismissed) => setNotice(!dismissed))
          .catch(() => setNotice(true))
      },
    ),
  )
  const dismissNotice = () => {
    setNotice(false)
    void props.notice?.dismiss().catch(() => {})
  }
  let placeholder: HTMLDivElement | undefined
  let frame = 0
  let sent = ""
  // Since when something has been over the pane, and the measure that comes back to it.
  let coveredSince: number | undefined
  let settle: ReturnType<typeof setTimeout> | undefined

  // The trace's payload is built only while the shell's trace is on.
  const tracing = props.bridge.tracing?.() === true
  const report = (value: VisualReport) => {
    if (props.projectID) value.projectID = props.projectID
    const key = JSON.stringify(value)
    if (key === sent) return
    sent = key
    props.bridge.report(value)
  }
  const hidden = (why?: ReportTrace["hidden"], box?: ReportTrace["box"]) => {
    // Nothing is over a pane that is not shown: a later occluder starts its settling afresh.
    coveredSince = undefined
    clearTimeout(settle)
    report({
      sessionID: props.sessionID,
      visible: false,
      occluded: false,
      ...(tracing ? { trace: { resizing: resizing(), ...(why ? { hidden: why } : {}), ...(box ? { box } : {}) } } : {}),
    })
  }
  const measure = () => {
    frame = 0
    if (!props.active || reading.open()) return hidden("inactive")
    if (!placeholder?.isConnected) return hidden("disconnected")
    const whole = placeholder.getBoundingClientRect()
    const raw = { x: whole.left, y: whole.top, width: whole.width, height: whole.height }
    // The native view never covers a resize handle: the person could not grab it there.
    const box = clearOfHandles(whole, paneHandles())
    if (box.width <= 0 || box.height <= 0) return hidden("empty", raw)
    // While the person drags a divider nothing can be meant to cover the
    // page: what passes under the pointer is incidental (B8).
    const dragging = resizing()
    const over = dragging ? undefined : occluder(placeholder, box)
    const now = performance.now()
    if (!over) coveredSince = undefined
    else coveredSince ??= now
    const waited = coveredSince === undefined ? 0 : now - coveredSince
    const covered = over !== undefined && (atOnce(over) || waited >= OCCLUDE_SETTLE_MS)
    clearTimeout(settle)
    if (over && !covered) settle = setTimeout(schedule, OCCLUDE_SETTLE_MS - waited + 1)
    report({
      sessionID: props.sessionID,
      rect: scaledRect(box, props.bridge.zoomFactor()),
      visible: true,
      occluded: covered,
      ...(tracing
        ? { trace: { resizing: dragging, box: raw, ...(over ? { occluder: describeOccluder(over) } : {}) } }
        : {}),
    })
  }
  // At most one report per frame, however many layout changes there were.
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(measure)
  }

  const stop = props.bridge.onState((state) => {
    if (state.sessionID !== props.sessionID) return
    const { quote, reading: excerpt, ...rest } = state
    setPane("state", reconcile(rest))
    reading.update(rest, props.active, excerpt)
    if (
      quote &&
      state.control === "person" &&
      props.active &&
      !state.shownElsewhere &&
      !state.busy &&
      state.view === "web" &&
      state.web.active === quote.tab &&
      state.web.tabs.some((tab) => tab.id === quote.tab && tab.url === quote.url && !tab.signedIn && !tab.loading)
    ) {
      if (!props.quote?.(quote.url + " · " + quote.date + "\n" + quote.text))
        setPane("message", "Return to the chat composer before adding a quote.")
    }
    if (state.focusAddress && props.active && !state.shownElsewhere && state.view === "web")
      setPane("focusTab", state.web.active)
    if (
      reading.open() ||
      state.closeFind ||
      state.shownElsewhere ||
      state.view !== "web" ||
      state.web.active !== pane.finding ||
      state.web.tabs.some((tab) => tab.id === pane.finding && (tab.loading || tab.loadError)) ||
      state.busy
    )
      setPane({ finding: undefined, findCount: undefined })
    if (state.focusFind && props.active && state.view === "web" && !state.shownElsewhere && !state.busy)
      focusFind(state.web.active)
    if (state.find && state.find.tab === pane.finding) setPane("findCount", state.find)
    // Sent once: the line stays until the next download.
    if (state.download) setPane("download", { line: downloadLine(state.download), tab: state.download.tab })
  })
  createEffect(
    on(
      () => props.sessionID,
      () =>
        setPane({
          state: undefined,
          message: undefined,
          download: undefined,
          focusTab: undefined,
          showSaved: undefined,
          showDownloads: undefined,
          opening: undefined,
          finding: undefined,
          findCount: undefined,
        }),
      { defer: true },
    ),
  )
  createEffect(on([() => props.active, () => props.sessionID, () => props.projectID], reading.clear, { defer: true }))
  createEffect(on([() => props.active, () => props.sessionID, () => props.projectID, reading.open], schedule))
  // The turn ended: the agent's cursor, left at its last target, goes.
  createEffect(
    on(
      () => Boolean(props.working),
      (working, before) => {
        if (before && !working) props.bridge.control(props.sessionID, "turn_end").catch(() => undefined)
      },
      { defer: true },
    ),
  )

  onMount(() => {
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule)
    if (placeholder) resize?.observe(placeholder)
    // Dialogs, menus and toasts are portalled into the body.
    const overlays = new MutationObserver(schedule)
    overlays.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "role", "data-expanded", "data-opened", "data-closed"],
    })
    window.addEventListener("resize", schedule)
    // A zoom change moves the device pixel ratio; the query is re-armed for the new one.
    let zoom: MediaQueryList | undefined
    const onZoom = () => {
      watchZoom()
      schedule()
    }
    const watchZoom = () => {
      zoom?.removeEventListener("change", onZoom)
      zoom = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`)
      zoom?.addEventListener("change", onZoom)
    }
    watchZoom()
    onCleanup(() => {
      resize?.disconnect()
      overlays.disconnect()
      window.removeEventListener("resize", schedule)
      zoom?.removeEventListener("change", onZoom)
    })
  })
  onCleanup(() => {
    stop()
    clearTimeout(settle)
    if (frame) cancelAnimationFrame(frame)
    hidden()
  })

  const tabs = () => pane.state?.tabs ?? []
  const active = () => pane.state?.active
  const control = () => pane.state?.control ?? "agent"
  const webTabs = () => pane.state?.web?.tabs ?? []
  const webTab = () => webTabs().find((tab) => tab.id === pane.state?.web?.active)
  const view = () => (pane.state?.view === "web" && webTab() ? "web" : "visual")
  // While the agent's command runs, the page is its: tabs wait (the person can still take over).
  const locked = () => control() === "agent" && Boolean(pane.state?.busy)
  const count = () => tabs().length + webTabs().length
  const empty = () => !count()
  const saved = () => pane.state?.web.saved ?? []
  const expanded = () => Boolean(pane.showSaved)
  const savedCount = () => saved().length + (pane.state?.web.library?.bookmarks.length ?? 0)
  let strip: HTMLDivElement | undefined
  // The active page can change outside the pane. Resizing may also change how many tabs fit.
  const reveal = () => {
    if (!props.active || !strip || strip.scrollWidth <= strip.clientWidth) return
    const selected = strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    if (!selected) return
    const bounds = strip.getBoundingClientRect()
    const tab = selected.parentElement!.getBoundingClientRect()
    if (tab.right > bounds.right) strip.scrollLeft += tab.right - bounds.right
    if (tab.left < bounds.left) strip.scrollLeft -= bounds.left - tab.left
  }
  createEffect(on([view, active, () => webTab()?.id, () => props.active, count], () => queueMicrotask(reveal)))
  onMount(() => {
    if (!strip || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(reveal)
    observer.observe(strip)
    onCleanup(() => observer.disconnect())
  })
  const moveTab: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (event) => {
    if (locked() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const all = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    const index = all.findIndex((element) => element === event.target)
    if (index < 0) return
    const positions: Record<string, number> = {
      Home: 0,
      End: all.length - 1,
      ArrowLeft: (index + all.length - 1) % all.length,
      ArrowRight: (index + 1) % all.length,
    }
    if (!Object.hasOwn(positions, event.key)) return
    event.preventDefault()
    const target = all[positions[event.key]]
    target?.focus()
    if (target?.getAttribute("aria-selected") !== "true") target?.click()
  }
  // A blank website tab has nothing to capture or download.
  const exports = () =>
    props.bridge.websitesOnly
      ? []
      : view() === "web"
        ? /^https?:\/\//i.test(webTab()?.url ?? "")
          ? WEB_EXPORTS
          : []
        : tabs().length > 0
          ? VISUAL_EXPORTS
          : []
  const transfers = () => pane.state?.web.transfers ?? []
  const receiving = () => transfers().filter((item) => item.status === "receiving").length
  const download = () => {
    const current = pane.download
    if (!current || (current.tab !== undefined && current.tab !== webTab()?.id)) return undefined
    return current.line
  }
  // While the person holds the browser and no turn runs, handing it back can
  // also tell the agent to carry on. A handover the agent still waits on keeps
  // its turn running (its hand-back resumes the agent by itself); one whose
  // wait ended (timed out, Stop) leaves none, so the button is offered then.
  const [continuing, setContinuing] = createSignal(false)
  const continuable = () => control() === "person" && !props.working && Boolean(props.send)
  const handBackAndContinue = () => {
    if (continuing()) return
    setContinuing(true)
    setPane("message", undefined)
    props.bridge
      .control(props.sessionID, "hand_back")
      .then((answer) => {
        // Handed back already, or taken back by the person during the wait: nothing to continue.
        if (!answer || answer.control !== "agent" || props.working) return
        // The note never reached the conversation: "Continue." alone would leave the agent unaware.
        if (!answer.noted) return setPane("message", text("visual.control.continueUnnoted"))
        // The hand-back's note has reached the conversation: it rides this message.
        if (!props.send?.(text("visual.control.continueMessage")))
          setPane("message", text("visual.control.continueFailed"))
      })
      .catch((error) => setPane("message", bridgeError(error)))
      .finally(() => setContinuing(false))
  }
  const act = (action: VisualAction, file?: string) => {
    setPane("message", undefined)
    const request =
      file === undefined
        ? props.bridge.control(props.sessionID, action)
        : props.bridge.control(props.sessionID, action, file)
    request.catch((error) => setPane("message", bridgeError(error)))
  }
  const send: VisualBridge["web"] = (session, action, args) => {
    // The menu hides the native page. An immediate search or zoom can beat
    // the next frame, so report the actual bounds before asking the page.
    if ((action === "find" || action === "zoom") && coveredSince !== undefined) {
      cancelAnimationFrame(frame)
      measure()
    }
    return props.bridge.web(session, action, args)
  }
  const web = (action: WebAction, args: Record<string, unknown> = {}) => send(props.sessionID, action, args)
  const browse = (action: WebAction, args: Record<string, unknown> = {}) => {
    setPane("message", undefined)
    const session = props.sessionID
    web(action, args)
      .then(() => {
        if (session === props.sessionID && (action.startsWith("reopen_") || action === "restore_tabs"))
          setPane("showSaved", false)
      })
      .catch((error) => {
        if (session === props.sessionID) setPane("message", bridgeError(error))
      })
  }
  // The person's own new tab: no approvals (the shell's browse path), the address bar focused.
  const newTab = () => {
    setPane("message", undefined)
    const session = props.sessionID
    web("new_tab")
      .then((result) => {
        const tab = (result as { tab?: unknown } | undefined)?.tab
        if (session === props.sessionID && typeof tab === "string") setPane("focusTab", tab)
      })
      .catch((error) => {
        if (session === props.sessionID) setPane("message", bridgeError(error))
      })
  }
  // Each time the pane shows with nothing in it, say whether websites are off.
  createEffect(
    on([() => props.active, empty], ([active, none]) => {
      if (!active || !none || !props.webBrowsing) return
      props
        .webBrowsing()
        .then((on) => setPane("webOff", !on))
        .catch(() => setPane("webOff", false))
    }),
  )
  const submit: JSX.EventHandler<HTMLFormElement, SubmitEvent> = (event) => {
    event.preventDefault()
    if (locked() || pane.opening) return
    const url = String(new FormData(event.currentTarget).get("address") ?? "").trim()
    if (!url) return
    const session = props.sessionID
    setPane({ opening: true, message: undefined })
    web("open_address", { url })
      .catch((error) => {
        if (session === props.sessionID) setPane("message", bridgeError(error))
      })
      .finally(() => {
        if (session === props.sessionID) setPane("opening", false)
      })
  }
  let field: HTMLInputElement | undefined
  function focusFind(id?: string) {
    if (!id) return
    setPane("finding", id)
    queueMicrotask(() => {
      if (pane.finding !== id || !props.active) return
      field?.focus()
      field?.select()
    })
  }
  createEffect(() => {
    if (!props.active) setPane({ finding: undefined, findCount: undefined })
  })
  const shortcut: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (event) => {
    if (!props.active || event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey) return
    if (!(event.metaKey || event.ctrlKey)) return
    if (event.key.toLowerCase() === "f" && view() === "web") {
      const tab = webTab()
      if (
        reading.open() ||
        locked() ||
        pane.state?.busy ||
        !tab?.loaded ||
        tab.loading ||
        tab.loadError ||
        !/^https?:/.test(tab.url)
      )
        return
      event.preventDefault()
      event.stopPropagation()
      focusFind(tab.id)
      return
    }
    if (event.key.toLowerCase() !== "l") return
    const address = event.currentTarget.querySelector<HTMLInputElement>("[data-browser-address]")
    if (!address || address.disabled) return
    event.preventDefault()
    event.stopPropagation()
    address.focus()
    address.select()
  }
  const showVisual = (file: string) => {
    if (view() === "web" && file === active()) return browse("switch_visual")
    if (file !== active()) act("switch_tab", file)
  }

  const single = () => count() === 1 && view() === "web"
  const profile = () => {
    const active = pane.state?.web.profile
    return active && active !== "default" ? profileLabel(active) : undefined
  }
  // Ordinary browsing only needs an address row. Keep approvals and a
  // running agent's controls visible without opening a menu.
  const controlBar = () =>
    view() !== "web" ||
    Boolean(props.working || pane.state?.busy || pane.state?.web.waiting || pane.state?.web.handover)
  const NewTab = () => (
    <button
      type="button"
      class="visual-pane__tab-new"
      aria-label="New tab"
      title="New tab"
      disabled={locked() || pane.opening}
      onClick={newTab}
    >
      <IconPlus size={16} strokeWidth={1.5} />
    </button>
  )
  const Control = () => (
    <>
      {" "}
      <button
        type="button"
        class="visual-pane__button"
        disabled={continuing()}
        onClick={() => act(control() === "agent" ? "take_over" : "hand_back")}
      >
        <Show when={!controlBar()}>
          <IconActivity size={16} />
        </Show>
        {control() === "agent" ? text("visual.control.takeOver") : text("visual.control.handBack")}
      </button>
      <Show when={continuable()}>
        <button type="button" class="visual-pane__button" disabled={continuing()} onClick={handBackAndContinue}>
          <Show when={!controlBar()}>
            <IconArrowRight size={16} />
          </Show>
          {text("visual.control.handBackContinue")}
        </button>
      </Show>
    </>
  )
  const More = () => (
    <>
      <div class="browser-menu-group">
        <Show when={hasLibrary(pane.state?.web)}>
          <button
            type="button"
            class="visual-pane__saved-toggle"
            aria-label={text("visual.control.saved") + " (" + savedCount() + ")"}
            title={text("visual.control.saved")}
            aria-expanded={expanded()}
            onClick={() => setPane({ showSaved: !expanded(), showDownloads: false })}
          >
            <IconFolder size={15} />
            {text("visual.control.saved")}
            <span>{savedCount() || ""}</span>
          </button>
        </Show>

        <Show when={transfers().length > 0}>
          <button
            type="button"

            title="Downloads"
            aria-label={receiving() ? `Downloads (${receiving()} active)` : "Downloads"}
            aria-expanded={Boolean(pane.showDownloads)}
            onClick={() => setPane({ showDownloads: !pane.showDownloads, showSaved: false })}
          >
            <IconDownload size={15} />
            Downloads<span>{receiving() || ""}</span>
          </button>
        </Show>

        <Show when={view() === "web"}>
          <For each={exports()}>
            {(item) => (
              <button
                type="button"
                disabled={locked() || !!webTab()?.loading || !!webTab()?.loadError}
                onClick={() => void exportAs(item)}
              >
                <Show when={item.kind === "capture"} fallback={<IconDownload size={16} />}>
                  <IconArtifact size={16} />
                </Show>
                {item.label}
              </button>
            )}
          </For>
        </Show>
      </div>
      <div class="browser-menu-group">
        <Show when={!controlBar()}>
          <Control />
        </Show>
        <Show when={props.openSettings}>
          <button
            type="button"
            onClick={() => props.openSettings?.()}
            aria-label={profile() ? "Browser profile, " + profile() : "Browser settings"}
          >
            <IconSettings size={16} />
            Browser settings<span>{profile()}</span>
          </button>
        </Show>
        <Show when={single() && webTab()}>
          {(tab) => (
            <button
              type="button"
              aria-label={"Close " + webLabel(tab())}
              disabled={locked()}
              onClick={() => browse("close_tab", { tab: tab().id })}
            >
              <IconX size={16} />
              Close tab
            </button>
          )}
        </Show>
      </div>
    </>
  )
  return (
    <div class="visual-pane" data-component="visual-pane" data-control={control()} onKeyDown={shortcut}>
      <div class="visual-pane__tabs" hidden={single()} data-empty={empty() || undefined}>
        <Show when={!pane.state?.shownElsewhere && empty() ? props.sessionID : undefined} keyed>
          {(_session) => (
            <form
              class="visual-pane__address visual-pane__first"
              data-focus-frame=""
              role="search"
              onSubmit={submit}
              aria-busy={Boolean(pane.opening)}
            >
              <span class="visual-pane__lock" aria-hidden="true">
                <IconSearch size={15} />
              </span>
              <input
                name="address"
                type="text"
                data-browser-address=""
                aria-label={text("visual.empty.search")}
                aria-keyshortcuts="Control+L Meta+L"
                placeholder={text("visual.empty.search")}
                autoCapitalize="off"
                spellcheck={false}
                autocomplete="off"
                enterkeyhint="go"
                disabled={locked()}
                readOnly={pane.opening}
                onInput={() => setPane("message", undefined)}
                onKeyDown={(event) => {
                  if (event.isComposing && event.key === "Enter") event.preventDefault()
                  if (event.key !== "Escape" || event.isComposing || pane.opening) return
                  if (!event.currentTarget.value && !pane.message) return
                  event.preventDefault()
                  event.stopPropagation()
                  event.currentTarget.value = ""
                  setPane("message", undefined)
                }}
              />
              <button
                type="submit"
                class="visual-pane__icon-button"
                disabled={locked() || pane.opening}
                title={text("visual.empty.openWebsite")}
              >
                <IconArrowRight size={16} />
                <span class="sr-only">{text("visual.empty.openWebsite")}</span>
              </button>
            </form>
          )}
        </Show>
        <div
          ref={strip}
          hidden={empty()}
          onKeyDown={moveTab}
          class="visual-pane__tablist"
          role="tablist"
          aria-label="Browser tabs"
        >
          <For each={tabs()}>
            {(file) => {
              const selected = () => view() === "visual" && file === active()
              return (
                <div class="visual-pane__tab" data-active={selected() ? "true" : undefined}>
                  <button
                    type="button"
                    role="tab"
                    class="visual-pane__tab-name"
                    aria-selected={selected()}
                    tabIndex={selected() ? 0 : -1}
                    disabled={locked()}
                    title={relativeToProject(props.directory, file)}
                    onClick={() => showVisual(file)}
                  >
                    <span class="visual-pane__tab-kind" aria-hidden="true">
                      <IconArtifact size={12} />
                    </span>
                    <span class="sr-only">Visual: </span>
                    <bdi>{visualLabel(file)}</bdi>
                  </button>
                  <button
                    type="button"
                    class="visual-pane__tab-close"
                    aria-label={`Close ${visualLabel(file)}`}
                    disabled={locked()}
                    onClick={() => act("close_tab", file)}
                  >
                    <IconX size={12} strokeWidth={1.5} />
                  </button>
                </div>
              )
            }}
          </For>
          <For each={webTabs()}>
            {(tab) => {
              const selected = () => view() === "web" && tab.id === webTab()?.id
              return (
                <div class="visual-pane__tab" data-active={selected() ? "true" : undefined}>
                  <button
                    type="button"
                    role="tab"
                    class="visual-pane__tab-name"
                    aria-selected={selected()}
                    tabIndex={selected() ? 0 : -1}
                    disabled={locked()}
                    title={tab.url}
                    onClick={() => !selected() && browse("switch_tab", { tab: tab.id })}
                  >
                    <span class="visual-pane__tab-kind" aria-hidden="true">
                      <IconVisual size={12} />
                    </span>
                    <span class="sr-only">Website: </span>
                    <bdi>{webLabel(tab)}</bdi>
                  </button>
                  <button
                    type="button"
                    class="visual-pane__tab-close"
                    aria-label={`Close ${webLabel(tab)}`}
                    disabled={locked()}
                    onClick={() => browse("close_tab", { tab: tab.id })}
                  >
                    <IconX size={12} strokeWidth={1.5} />
                  </button>
                </div>
              )
            }}
          </For>
        </div>
        <Show when={!empty() && !single()}>
          <NewTab />
        </Show>
        <Show when={count() > 1}>
          <DropdownMenu placement="bottom-end" gutter={6}>
            <DropdownMenu.Trigger
              class="visual-pane__button visual-pane__overview"
              aria-label={text("visual.control.tabs")}
              title={text("visual.control.tabs")}
              disabled={locked()}
            >
              {count()} <IconChevronDown size={14} />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content class="visual-pane__tab-menu" aria-label={text("visual.control.tabs")}>
                <For each={tabs()}>
                  {(file) => (
                    <TabItem
                      label={visualLabel(file)}
                      active={view() === "visual" && file === active()}
                      locked={locked()}
                      select={() => showVisual(file)}
                    />
                  )}
                </For>
                <For each={webTabs()}>
                  {(tab) => (
                    <TabItem
                      website
                      label={webLabel(tab)}
                      origin={siteOrigin(tab.url)}
                      active={view() === "web" && tab.id === webTab()?.id}
                      locked={locked()}
                      select={() => browse("switch_tab", { tab: tab.id })}
                    />
                  )}
                </For>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
        </Show>
        <Show when={view() !== "web" && (hasLibrary(pane.state?.web) || transfers().length || props.openSettings)}>
          <BrowserMenu scope={props.sessionID} active={props.active} profile={profile()} busy={Boolean(receiving())}>
            <More />
          </BrowserMenu>
        </Show>
      </div>
      <Show when={empty() && !pane.state?.shownElsewhere && pane.webOff}>
        <p role="status" class="visual-pane__message">
          {props.bridge.websitesOnly
            ? "Web browsing is off for the agent. You can still visit a website."
            : text("visual.empty.webOff")}{" "}
          <button type="button" class="visual-pane__link" onClick={() => props.openSettings?.()}>
            {text("visual.empty.settings")}
          </button>
        </p>
      </Show>
      <Show when={pane.state?.web.savedLocked}>
        <p class="visual-pane__message" role="status">
          Saved pages are locked. Check your system keyring.
        </p>
      </Show>
      <Show when={pane.state?.link}>
        {(link) => (
          <LinkBar
            link={link()}
            sites={props.sites}
            auto={props.active && !pane.state?.shownElsewhere}
            open={(url) => web("open_link", { url }).then(() => undefined)}
            dismiss={() => browse("dismiss_link")}
          />
        )}
      </Show>
      <Show when={!reading.open() && view() === "web" && webTab()}>
        {(tab) => (
          <>
            <WebChrome
              t={text}
              tab={tab()}
              saved={saved().includes(tab().url)}
              savedPersistent={pane.state?.web.savedPersistent}
              locked={locked()}
              active={props.active}
              profile={profile()}
              receiving={Boolean(receiving())}
              newTab={
                <Show when={single()}>
                  <NewTab />
                </Show>
              }
              menu={<More />}
              canZoom={control() === "person" && !pane.state?.busy}
              web={web}
              focus={tab().id === pane.focusTab}
              onFocused={() => setPane("focusTab", undefined)}
              onFind={() => {
                if (!pane.state?.busy) focusFind(tab().id)
              }}
              finding={pane.finding === tab().id}
            />
            <Show when={pane.finding && pane.finding === tab().id ? pane.finding : undefined} keyed>
              {(id) => (
                <FindBar
                  t={text}
                  ref={(input) => (field = input)}
                  session={props.sessionID}
                  tab={id}
                  web={send}
                  count={pane.findCount}
                  clear={() => setPane("findCount", undefined)}
                  close={() => {
                    setPane({ finding: undefined, findCount: undefined })
                    setPane("focusTab", id)
                  }}
                />
              )}
            </Show>
            <Show
              when={
                pane.state?.web.handover && control() === "person" && !tab().signedIn && /^https?:\/\//.test(tab().url)
              }
            >
              <div class="visual-pane__signin">
                <span>Already signed in on this page?</span>
                <button
                  type="button"
                  class="visual-pane__button"
                  onClick={() => browse("mark_signed_in", { tab: tab().id, url: tab().url })}
                >
                  I signed in
                </button>
              </div>
            </Show>
            <Show when={!pane.showDownloads && download()}>
              {(line) => (
                <p class="visual-pane__message" role="status">
                  {line()}
                </p>
              )}
            </Show>
          </>
        )}
      </Show>
      <Show when={(pane.showDownloads && transfers().length > 0) || (expanded() && hasLibrary(pane.state?.web))}>
        <div class="browser-drawer">
          <button
            type="button"
            class="visual-pane__icon-button browser-drawer-close"
            aria-label={pane.showDownloads ? "Close downloads" : "Close saved pages"}
            onClick={() => setPane({ showDownloads: false, showSaved: false })}
          >
            <IconX size={14} />
          </button>
          <Show when={pane.showDownloads && transfers().length > 0}>
            <BrowserDownloads items={transfers()} />
          </Show>

          <Show when={expanded() && hasLibrary(pane.state?.web) && pane.state?.web}>
            {(web) => (
              <BrowserLibrary
                web={web()}
                current={view() === "web" ? webTab() : undefined}
                locked={locked()}
                browse={browse}
              />
            )}
          </Show>
        </div>
      </Show>
      {/* Control shows while there is a page, and while the person holds it with none
          (closing the last tab must not leave them without Hand back). */}
      <Show when={controlBar() && (!empty() || control() === "person")}>
        <div class="visual-pane__bar">
          <Show
            when={view() === "web" && webTab()}
            fallback={
              <>
                <span class="visual-pane__path" title={active()}>
                  {active() ? relativeToProject(props.directory, active()!) : ""}
                </span>
                <Show when={tabs().length > 0}>
                  <span class="visual-pane__label">Page written by the agent</span>
                </Show>
              </>
            }
          >
            {/* The page's title shows in its tab only. A navigation waiting for the
                person's answer says so here, in the bar: the page keeps its place and
                size (a strip of its own would resize it, and a resized native view
                can show black until it draws again), and stays as it was drawn. */}
            <Show when={pane.state?.web?.waiting} fallback={<span class="visual-pane__spacer" />}>
              {(waiting) => {
                const line = () =>
                  text(waiting().kind === "submit" ? "visual.control.waitingSubmit" : "visual.control.waiting").replace(
                    "{{origin}}",
                    waiting().origin,
                  )
                return (
                  <button
                    type="button"
                    class="visual-pane__waiting"
                    data-slot="visual-waiting"
                    title={line()}
                    onClick={showCard}
                  >
                    {line()}
                  </button>
                )
              }}
            </Show>
          </Show>
          {/* While a navigation waits for the person, the line before says what the agent waits on. */}
          <span
            class="visual-pane__indicator"
            data-control={control()}
            hidden={view() === "web" && !!webTab() && !!pane.state?.web?.waiting}
          >
            {/* The agent drives for its whole turn, not only while a command runs:
                between its steps it is still working. While it is idle the
                address bar and tabs are the person's to use. */}
            {control() === "person"
              ? text("visual.control.inControl")
              : pane.state?.busy || props.working
                ? text("visual.control.agentDriving")
                : text("visual.control.agentIdle")}
          </span>
          <Control />
          <Show when={view() !== "web" && !reading.open() && exports().length > 0}>
            <DropdownMenu placement="bottom-end">
              <DropdownMenu.Trigger class="visual-pane__button">
                <IconDownload size={16} strokeWidth={1.5} />
                Export
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content class="visual-pane__export-menu">
                  <For each={exports()}>
                    {(item) => (
                      <DropdownMenu.Item onSelect={() => void exportAs(item)}>
                        <DropdownMenu.ItemLabel>{item.label}</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                    )}
                  </For>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu>
          </Show>
        </div>
      </Show>
      <Show when={notice()}>
        <div class="visual-pane__notice" role="note" data-slot="browser-privacy">
          <p>{text("visual.notice.privacy")}</p>
          <button type="button" class="visual-pane__button" onClick={dismissNotice}>
            {text("visual.notice.dismiss")}
          </button>
        </div>
      </Show>
      <Show when={pane.message}>
        {(message) => (
          <p class="visual-pane__message" role="status">
            {message()}
          </p>
        )}
      </Show>
      <Show when={!reading.open() && reading.pages()[0]}>
        {(page) => (
          <div class="web-reading__notice">
            <span role="status">
              {page().kind === "compare"
                ? "First passage ready. Select text on another page and choose Compare selection."
                : page().text}
            </span>
            <button type="button" class="visual-pane__button" onClick={reading.clear}>
              {page().kind === "compare" ? "Clear" : "Dismiss"}
            </button>
          </div>
        )}
      </Show>
      <div
        ref={placeholder}
        class="visual-pane__page"
        data-slot="visual-placeholder"
        aria-busy={pane.state?.busy || pane.opening || webTab()?.loading ? "true" : undefined}
      >
        <Show when={reading.open()}>
          <WebReading
            pages={reading.pages()}
            close={() => {
              reading.clear()
              setPane("focusTab", webTab()?.id)
            }}
          />
        </Show>
        <Show when={pane.state?.shownElsewhere}>
          <p>Shown in another window</p>
        </Show>
      </div>
    </div>
  )

  // The live approval card in the conversation, brought into view.
  // The live card of this conversation (a tool's own, or a delegated
  // worker's inside it), a browser request's first.
  function showCard() {
    const part = `[data-component="tool-part-wrapper"][data-session-id="${CSS.escape(props.sessionID)}"]`
    const live = (more = "") =>
      `${part}[data-permission="true"]${more}, ${part} [data-component="tool-part-wrapper"][data-permission="true"]${more}`
    const card =
      document.querySelector<HTMLElement>(live('[data-request-permission^="browser"]')) ??
      document.querySelector<HTMLElement>(live())
    card?.scrollIntoView({ block: "center", behavior: "smooth" })
  }

  async function exportAs(item: ExportItem) {
    setPane("message", undefined)
    try {
      const result = await props.bridge.exportAs(props.sessionID, item.kind)
      setPane(
        "message",
        result.ok ? item.saved(relativeToProject(props.directory, result.path)) : `${item.failed}: ${result.error}`,
      )
    } catch (error) {
      setPane("message", `${item.failed}: ${bridgeError(error)}`)
    }
  }
}

function TabItem(props: {
  label: string
  origin?: string
  website?: boolean
  active: boolean
  locked: boolean
  select: () => void
}) {
  return (
    <DropdownMenu.Item
      disabled={props.locked}
      aria-current={props.active ? "page" : undefined}
      textValue={props.label}
      onSelect={() => !props.locked && !props.active && props.select()}
    >
      <Show when={props.website} fallback={<IconArtifact size={16} />}>
        <IconVisual size={16} />
      </Show>
      <DropdownMenu.ItemLabel>
        <bdi>{props.label}</bdi>
        <Show when={props.origin}>{(origin) => <small dir="ltr">{origin()}</small>}</Show>
      </DropdownMenu.ItemLabel>
      <Show when={props.active}>
        <IconCheckCircle size={16} />
      </Show>
    </DropdownMenu.Item>
  )
}
