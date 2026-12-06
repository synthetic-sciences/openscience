import { children, createEffect, createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js"
import { type UiI18nKey, useI18n } from "../context/i18n"
import { Card } from "./card"
import { Collapsible } from "./collapsible"
import { Icon, IconProps } from "./icon"
import { Spinner } from "./spinner"
import { browserSummary, shortURLs } from "./website-urls"
import {
  errorLine,
  humanizeToolName,
  toolErrorDisplay,
  toolOutcome,
  type ToolOutcome,
  type ToolSummary,
} from "./tool-display"

export type TriggerTitle = {
  title: string
  titleClass?: string
  subtitle?: string
  subtitleClass?: string
  args?: string[]
  argsClass?: string
  action?: JSX.Element
}

const isTriggerTitle = (val: any): val is TriggerTitle => {
  return (
    typeof val === "object" && val !== null && "title" in val && (typeof Node === "undefined" || !(val instanceof Node))
  )
}

export interface BasicToolProps {
  icon: IconProps["name"]
  trigger: TriggerTitle | JSX.Element
  children?: JSX.Element
  hideDetails?: boolean
  defaultOpen?: boolean
  forceOpen?: boolean
  locked?: boolean
  onSubtitleClick?: () => void
  /** Preserve call state without adding another status rail to the transcript. */
  tool?: string
  status?: string
  time?: { start: number; end?: number }
  summary?: ToolSummary[]
  error?: string
  metadata?: Record<string, unknown>
}

/** @internal Exported for the focused memoization regression test. */
export function resolveBasicToolChildren(getChildren: () => JSX.Element) {
  return children(getChildren)
}

const glyphLabel: Record<ToolOutcome, UiI18nKey> = {
  pending: "ui.tool.status.pending",
  running: "ui.tool.status.running",
  done: "ui.tool.status.done",
  error: "ui.tool.status.error",
  cancelled: "ui.tool.status.cancelled",
}

function ToolFailure(props: { tool: string; error: string }) {
  const display = () => toolErrorDisplay(props.tool, props.error)
  return (
    <Card
      variant={toolOutcome("error", props.error) === "cancelled" ? "normal" : "error"}
      data-slot="basic-tool-failure"
    >
      <div data-component="tool-error" data-outcome={toolOutcome("error", props.error)}>
        <Icon name="circle-ban-sign" size="small" />
        <div data-slot="message-part-tool-error-body">
          <Switch>
            <Match when={display().title}>
              {(title) => (
                <div data-slot="message-part-tool-error-content">
                  <div data-slot="message-part-tool-error-title">{title()}</div>
                  <span data-slot="message-part-tool-error-message">{display().message}</span>
                </div>
              )}
            </Match>
            <Match when={true}>
              <span data-slot="message-part-tool-error-message">{display().message}</span>
            </Match>
          </Switch>
          <Show when={display().details}>
            {(details) => (
              <details data-slot="message-part-tool-error-details">
                <summary>Technical details</summary>
                <pre>{details()}</pre>
              </details>
            )}
          </Show>
        </div>
      </div>
    </Card>
  )
}

export function BasicTool(props: BasicToolProps) {
  const i18n = useI18n()
  const [open, setOpen] = createSignal(props.defaultOpen ?? false)
  const content = resolveBasicToolChildren(() => props.children)
  const outcome = createMemo(() =>
    toolOutcome(props.status, props.error, props.tool === "bash" ? props.metadata?.exit : undefined),
  )
  const detail = createMemo(() => {
    if (props.error) return errorLine(props.error)
    return (props.summary ?? []).map((item) => i18n.t(item.key, item.params)).join(" · ")
  })
  const detailed = () => !props.hideDetails && (!!props.error || !!content())
  const failed = () => outcome() === "error" || outcome() === "cancelled"

  createEffect(() => {
    if (props.forceOpen) setOpen(true)
  })

  const handleOpenChange = (value: boolean) => {
    if (props.locked && !value) return
    setOpen(value)
  }

  return (
    <Collapsible open={open()} onOpenChange={handleOpenChange}>
      <Collapsible.Trigger>
        <div data-component="tool-trigger" data-outcome={props.status ? outcome() : undefined}>
          <div data-slot="basic-tool-tool-trigger-content">
            <span
              data-slot="basic-tool-tool-status"
              data-outcome={props.status ? outcome() : undefined}
              role={props.status ? "img" : undefined}
              aria-label={props.status ? i18n.t(glyphLabel[outcome()]) : undefined}
              title={props.status ? [i18n.t(glyphLabel[outcome()]), detail()].filter(Boolean).join(" · ") : undefined}
            >
              <Switch>
                <Match when={props.status && outcome() === "pending"}>
                  <Icon name="clock" size="small" />
                </Match>
                <Match when={props.status && outcome() === "running"}>
                  <Spinner />
                </Match>
                <Match when={props.status && outcome() === "cancelled"}>
                  <Icon name="circle-ban-sign" size="small" />
                </Match>
                <Match when={props.status && outcome() === "error"}>
                  <Icon name="circle-x" size="small" />
                </Match>
                <Match when={true}>
                  <Icon name={props.icon} size="small" />
                </Match>
              </Switch>
            </span>
            <div data-slot="basic-tool-tool-info">
              <Switch>
                <Match when={isTriggerTitle(props.trigger) && props.trigger}>
                  {(trigger) => (
                    <div data-slot="basic-tool-tool-info-structured">
                      <div data-slot="basic-tool-tool-info-main">
                        <span
                          data-slot="basic-tool-tool-title"
                          classList={{
                            [trigger().titleClass ?? ""]: !!trigger().titleClass,
                          }}
                        >
                          {trigger().title}
                        </span>
                        <Show when={props.status && (failed() || outcome() === "pending")}>
                          <span data-slot="basic-tool-tool-failure-label" title={detail()}>
                            {i18n.t(glyphLabel[outcome()])}
                          </span>
                        </Show>
                        <Show when={trigger().subtitle}>
                          <span
                            data-slot="basic-tool-tool-subtitle"
                            classList={{
                              [trigger().subtitleClass ?? ""]: !!trigger().subtitleClass,
                              clickable: !!props.onSubtitleClick,
                            }}
                            onClick={(e) => {
                              if (props.onSubtitleClick) {
                                e.stopPropagation()
                                props.onSubtitleClick()
                              }
                            }}
                          >
                            {trigger().subtitle}
                          </span>
                        </Show>
                        <Show when={trigger().args?.length}>
                          <For each={trigger().args}>
                            {(arg) => (
                              <span
                                data-slot="basic-tool-tool-arg"
                                classList={{
                                  [trigger().argsClass ?? ""]: !!trigger().argsClass,
                                }}
                              >
                                {arg}
                              </span>
                            )}
                          </For>
                        </Show>
                      </div>
                      <Show when={trigger().action}>{trigger().action}</Show>
                    </div>
                  )}
                </Match>
                <Match when={true}>{props.trigger as JSX.Element}</Match>
              </Switch>
            </div>
          </div>
          <Show when={detailed() && !props.locked}>
            <Collapsible.Arrow />
          </Show>
        </div>
      </Collapsible.Trigger>
      <Show when={detailed()}>
        <Collapsible.Content>
          {content()}
          <Show when={props.error}>{(error) => <ToolFailure tool={props.tool ?? "tool"} error={error()} />}</Show>
        </Collapsible.Content>
      </Show>
    </Collapsible>
  )
}

export function GenericTool(props: {
  tool: string
  input?: Record<string, any>
  metadata?: Record<string, any>
  output?: string
  status?: string
  time?: { start: number; end?: number }
  summary?: ToolSummary[]
  error?: string
  hideDetails?: boolean
  defaultOpen?: boolean
  forceOpen?: boolean
  locked?: boolean
  title?: string
}) {
  // The receipt the tool wrote for itself ("Dropped: Logistic-heavy blend",
  // "Compare 2 runs") says more than any input field; a study or experiments
  // call has no command or path and read as a bare "Study" without it.
  const subtitle = () => {
    const receipt = props.title?.trim()
    if (receipt && receipt.toLowerCase() !== humanizeToolName(props.tool).toLowerCase()) return receipt
    const input = props.input ?? {}
    const first = input.command ?? input.description ?? input.query ?? input.path ?? input.pattern
    return typeof first === "string" ? first : undefined
  }
  const i18n = useI18n()
  const website = (output: string) =>
    browserSummary(output, {
      done: (action) => i18n.t("ui.browser.done", { action }),
      status: (status) => i18n.t("ui.browser.status", { status }),
      notApproved: (url) => i18n.t("ui.browser.notApproved", { url }),
      closed: (tab) => i18n.t("ui.browser.closed", { tab }),
      handedBack: i18n.t("ui.browser.handedBack"),
      notHandedBack: i18n.t("ui.browser.notHandedBack"),
      signedIn: i18n.t("ui.browser.signedIn"),
    }) ?? shortURLs(output)
  return (
    <BasicTool
      icon="mcp"
      tool={props.tool}
      status={props.status}
      time={props.time}
      summary={props.summary}
      error={props.error}
      metadata={props.metadata}
      hideDetails={props.hideDetails}
      defaultOpen={props.defaultOpen}
      forceOpen={props.forceOpen}
      locked={props.locked}
      trigger={{ title: humanizeToolName(props.tool), subtitle: subtitle() }}
    >
      <Show when={props.output}>
        {(output) => (
          <div data-component="tool-output" data-scrollable>
            <pre>
              {/* A Browser row: a short summary, never the raw JSON or the page's snapshot;
                  website addresses show as origin and path (see shortURLs). */}
              <code>{WEBSITE_TOOLS.has(props.tool) ? website(output()) : output()}</code>
            </pre>
          </div>
        )}
      </Show>
    </BasicTool>
  )
}

/** Tools whose output carries website addresses (a sign-in page's can run to hundreds of characters). */
const WEBSITE_TOOLS = new Set(["browser"])
