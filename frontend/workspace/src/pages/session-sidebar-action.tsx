import { Show, type JSX } from "solid-js"
import { IconCpu, IconFolder, IconTerminal, IconActivity, IconBookOpen } from "@/atlas/shared/Icon"
import { preloadTerminal } from "@/components/terminal"
import { useLanguage } from "@/context/language"
import "./session-sidebar.css"

export type SessionContext =
  "files" | "terminal" | "canvas" | "kernels" | "autoresearch" | "references" | "trace" | "artifact"

export function CompactContextActions(props: {
  context: SessionContext
  contextOpen: boolean
  onContext: (context: SessionContext) => void
}): JSX.Element {
  const language = useLanguage()
  return (
    <div class="workspace-header__context-actions" style={{ display: "contents" }}>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "files" && props.contextOpen}
        onClick={() => props.onContext("files")}
      >
        <IconFolder size={16} strokeWidth={1.5} />
        {language.t("sidebar.files.label")}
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
        {language.t("sidebar.terminal.label")}
      </button>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "kernels" && props.contextOpen}
        onClick={() => props.onContext("kernels")}
      >
        <IconCpu size={16} strokeWidth={1.5} />
        {language.t("sidebar.compute.label")}
      </button>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "references" && props.contextOpen}
        onClick={() => props.onContext("references")}
      >
        <IconBookOpen size={16} strokeWidth={1.5} /> {language.t("sidebar.references.label")}
      </button>
      <button
        type="button"
        role="menuitem"
        aria-pressed={props.context === "autoresearch" && props.contextOpen}
        onClick={() => props.onContext("autoresearch")}
      >
        <IconActivity size={16} strokeWidth={1.5} />
        {language.t("sidebar.autoresearch.label")}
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
  context: SessionContext
  contextOpen: boolean
  onContext: (context: SessionContext) => void
}): JSX.Element {
  const language = useLanguage()
  return (
    <div class="session-sidebar__context-actions">
      <div class="session-sidebar__group-label" aria-hidden="true">
        {language.t("sidebar.group.workspace")}
      </div>
      <div class="session-sidebar__action-list">
        <SidebarAction
          label={language.t("sidebar.files.label")}
          detail={language.t("sidebar.files.detail")}
          ariaLabel={language.t("sidebar.files.aria")}
          active={props.context === "files" && props.contextOpen}
          onClick={(_event?: Event) => props.onContext("files")}
        >
          <IconFolder size={16} strokeWidth={1.5} />
        </SidebarAction>
        <SidebarAction
          label={language.t("sidebar.terminal.label")}
          detail={language.t("sidebar.terminal.detail")}
          ariaLabel={language.t("sidebar.terminal.aria")}
          shortcut="⌃`"
          active={props.context === "terminal" && props.contextOpen}
          onWarm={preloadTerminal}
          onClick={(_event?: Event) => props.onContext("terminal")}
        >
          <IconTerminal size={16} strokeWidth={1.5} />
        </SidebarAction>
        <SidebarAction
          label={language.t("sidebar.compute.label")}
          detail={language.t("sidebar.compute.detail")}
          ariaLabel={language.t("sidebar.compute.aria")}
          active={props.context === "kernels" && props.contextOpen}
          onClick={(_event?: Event) => props.onContext("kernels")}
        >
          <IconCpu size={16} strokeWidth={1.5} />
        </SidebarAction>
        <SidebarAction
          label={language.t("sidebar.references.label")}
          detail={language.t("sidebar.references.detail")}
          ariaLabel={language.t("sidebar.references.aria")}
          active={props.context === "references" && props.contextOpen}
          onClick={() => props.onContext("references")}
        >
          <IconBookOpen size={16} strokeWidth={1.5} />
        </SidebarAction>
        <SidebarAction
          label={language.t("sidebar.autoresearch.label")}
          detail={language.t("sidebar.autoresearch.detail")}
          ariaLabel={language.t("sidebar.autoresearch.aria")}
          active={props.context === "autoresearch" && props.contextOpen}
          onClick={(_event?: Event) => props.onContext("autoresearch")}
        >
          <IconActivity size={16} strokeWidth={1.5} />
        </SidebarAction>
      </div>
    </div>
  )
}
