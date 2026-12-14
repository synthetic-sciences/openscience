import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { Show, type JSX } from "solid-js"
import {
  IconMoreH,
  IconDownload,
  IconCpu,
  IconFolder,
  IconTerminal,
  IconActivity,
  IconBookOpen,
  IconVisual,
} from "@/atlas/shared/Icon"
import { preloadTerminal } from "@/components/terminal"
import type { dict as en } from "@/i18n/en"
import { publicContextAvailable } from "./public-contexts"
import "./session-sidebar.css"

import type { ContextTab } from "@/atlas/store/ui"

export type SessionContext = ContextTab

type SidebarKey = Extract<keyof typeof en, `session.context.browser${string}`>
const ENGLISH: Record<SidebarKey, string> = {
  "session.context.browser": "Browser",
  "session.context.browser.detail": "Websites and visuals",
  "session.context.browser.open": "Open the browser",
}
const translate = (t: ((key: SidebarKey) => string) | undefined) => (key: SidebarKey) => t?.(key) ?? ENGLISH[key]

/** Contexts that need a conversation: from a new one, opening them starts it, as Terminal always has. */
export function contextNeedsSession(context: SessionContext) {
  return context === "terminal" || context === "visual" || context === "sidechat"
}

export function CompactContextActions(props: {
  context: SessionContext
  contextOpen: boolean
  onContext: (context: SessionContext) => void
  t?: (key: SidebarKey) => string
}): JSX.Element {
  const text = translate(props.t)
  return (
    <div class="workspace-header__context-actions" style={{ display: "contents" }}>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "files" && props.contextOpen}
        onClick={() => props.onContext("files")}
      >
        <IconFolder size={16} strokeWidth={1.5} />
        Files
      </button>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "terminal" && props.contextOpen}
        onPointerEnter={preloadTerminal}
        onFocus={preloadTerminal}
        onClick={() => props.onContext("terminal")}
      >
        <IconTerminal size={16} strokeWidth={1.5} />
        Terminal
      </button>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "kernels" && props.contextOpen}
        onClick={() => props.onContext("kernels")}
      >
        <IconCpu size={16} strokeWidth={1.5} />
        Compute
      </button>
      {/* Browser references and the Browser are desktop-app only. */}
      <Show when={publicContextAvailable("references")}>
        <button
          type="button"
          role="menuitem"
          aria-pressed={props.context === "references" && props.contextOpen}
          onClick={() => props.onContext("references")}
        >
          <IconBookOpen size={16} strokeWidth={1.5} /> Browser references
        </button>
      </Show>
      {/* The Browser pane needs the desktop shell's visual engine. */}
      <Show when={publicContextAvailable("visual")}>
        <button
          type="button"
          role="menuitem"
          aria-pressed={props.context === "visual" && props.contextOpen}
          onClick={() => props.onContext("visual")}
        >
          <IconVisual size={16} strokeWidth={1.5} />
          {text("session.context.browser")}
        </button>
      </Show>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "autoresearch" && props.contextOpen}
        onClick={() => props.onContext("autoresearch")}
      >
        <IconActivity size={16} strokeWidth={1.5} />
        Autoresearch
      </button>
    </div>
  )
}

export function SidebarAction(props: {
  class?: string
  label: string
  detail: string
  ariaLabel: string
  shortcut?: string
  active?: boolean
  disabled?: boolean
  onWarm?: () => void
  onClick: () => void
  children: JSX.Element
}): JSX.Element {
  return (
    <button
      type="button"
      class={`session-sidebar__action${props.class ? ` ${props.class}` : ""}`}
      aria-label={props.ariaLabel}
      data-tooltip={props.label}
      aria-pressed={props.active === undefined ? undefined : props.active}
      data-selected={props.active ? "true" : undefined}
      disabled={props.disabled}
      onPointerEnter={() => props.onWarm?.()}
      onFocus={() => props.onWarm?.()}
      onClick={() => props.onClick()}
    >
      <span class="session-sidebar__action-icon" aria-hidden="true">
        {props.children}
      </span>
      <span class="session-sidebar__action-copy">
        <strong>{props.label}</strong>
        <span>{props.detail}</span>
      </span>
      <Show when={props.shortcut}>
        <kbd aria-hidden="true">{props.shortcut}</kbd>
      </Show>
    </button>
  )
}

export function SessionSidebarActions(props: {
  terminalShortcut?: string
  onImport?: (trigger?: HTMLButtonElement) => void
  context: SessionContext
  contextOpen: boolean
  onContext: (context: SessionContext) => void
  t?: (key: SidebarKey) => string
}): JSX.Element {
  const text = translate(props.t)
  let trigger: HTMLButtonElement | undefined
  let open: (() => void) | undefined
  const secondary = () => props.contextOpen && (props.context === "kernels" || props.context === "autoresearch")
  return (
    <div class="session-sidebar__action-list">
      <SidebarAction
        label="Files"
        detail="Project files"
        ariaLabel="Open project files"
        active={props.context === "files" && props.contextOpen}
        onClick={() => props.onContext("files")}
      >
        <IconFolder size={16} strokeWidth={1.5} />
      </SidebarAction>
      <SidebarAction
        label="Terminal"
        detail="Project shell"
        ariaLabel="Open project terminal"
        shortcut={props.terminalShortcut}
        active={props.context === "terminal" && props.contextOpen}
        onWarm={preloadTerminal}
        onClick={() => props.onContext("terminal")}
      >
        <IconTerminal size={16} strokeWidth={1.5} />
      </SidebarAction>
      <Show when={publicContextAvailable("visual")}>
        <SidebarAction
          label={text("session.context.browser")}
          detail={text("session.context.browser.detail")}
          ariaLabel={text("session.context.browser.open")}
          active={props.context === "visual" && props.contextOpen}
          onClick={() => props.onContext("visual")}
        >
          <IconVisual size={16} strokeWidth={1.5} />
        </SidebarAction>
      </Show>

      <DropdownMenu placement="bottom-start" gutter={4}>
        <DropdownMenu.Trigger
          ref={trigger}
          class="session-sidebar__action"
          aria-label="More workspace tools"
          data-tooltip="More workspace tools"
          data-selected={secondary() || undefined}
        >
          <span class="session-sidebar__action-icon" aria-hidden="true">
            <IconMoreH size={17} />
          </span>
          <span class="session-sidebar__action-copy">
            <strong>More</strong>
          </span>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            class="session-sidebar__tools"
            onCloseAutoFocus={() => {
              // Let the next panel or dialog own focus after the menu closes.
              if (open) queueMicrotask(open)
              open = undefined
            }}
          >
            <DropdownMenu.Item
              onSelect={() => {
                open = () => props.onContext("kernels")
              }}
            >
              <IconCpu size={16} strokeWidth={1.5} />
              <DropdownMenu.ItemLabel>Compute</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              onSelect={() => {
                open = () => props.onContext("autoresearch")
              }}
            >
              <IconActivity size={16} strokeWidth={1.5} />
              <DropdownMenu.ItemLabel>Autoresearch</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
            <Show when={props.onImport}>
              <DropdownMenu.Separator />
              <DropdownMenu.Item
                onSelect={() => {
                  open = () => props.onImport?.(trigger)
                }}
              >
                <IconDownload size={16} strokeWidth={1.5} />
                <DropdownMenu.ItemLabel>Import chat…</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
            </Show>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </div>
  )
}
