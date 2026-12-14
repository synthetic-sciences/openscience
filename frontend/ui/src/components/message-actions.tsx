import type { ParentProps } from "solid-js"
import { DropdownMenu } from "./dropdown-menu"
import { Icon } from "./icon"

export function MessageActions(props: ParentProps<{ kind: "prompt" | "response" }>) {
  const label = () => "More " + props.kind + " actions"
  return (
    <DropdownMenu placement={props.kind === "prompt" ? "bottom-end" : "bottom-start"} gutter={5}>
      <DropdownMenu.Trigger class="message-actions-trigger" aria-label={label()} title={label()} type="button">
        <Icon name="more-horizontal" size="small" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content class="message-actions-menu" aria-label={label()}>
          {props.children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  )
}
