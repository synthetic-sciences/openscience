import { Dialog } from "@kobalte/core/dialog"
import { createEffect, createSignal, on, type ParentProps } from "solid-js"
import { IconMoreH } from "@/atlas/shared/Icon"

export function BrowserMenu(props: ParentProps<{ scope: string; active?: boolean; busy?: boolean; profile?: string }>) {
  const [open, setOpen] = createSignal(false)
  let trigger: HTMLButtonElement | undefined
  let acted = false
  const close = () => {
    acted = true
    trigger?.focus()
    setOpen(false)
  }
  createEffect(on([() => props.scope, () => props.active], () => setOpen(false)))

  return (
    <Dialog
      modal={false}
      open={open()}
      onOpenChange={(value) => {
        if (value) acted = false
        setOpen(value)
      }}
    >
      <Dialog.Trigger
        ref={trigger}
        class="visual-pane__icon-button browser-menu-trigger"
        aria-label="Browser menu"
        title={props.profile ? `Browser menu · ${props.profile}` : "Browser menu"}
        data-busy={props.busy || undefined}
        data-profile={props.profile?.[0]}
      >
        <IconMoreH size={17} />
      </Dialog.Trigger>
      {/* A portal over the native page would force the shell to detach the entire view. */}
      <Dialog.Content
        class="browser-menu"
        aria-label="Browser menu"
        onCloseAutoFocus={(event) => {
          if (acted) event.preventDefault()
        }}
        onClick={(event) => {
          if (!(event.target instanceof Element) || !event.target.closest("button:not(:disabled)")) return
          close()
        }}
        onKeyDown={(event) => {
          // In compact windows the inspector also closes on Escape.
          if (event.key === "Escape" && !event.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            return close()
          }
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"))
          if (!items.length) return
          const current = items.findIndex((button) => button === document.activeElement)
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : event.key === "ArrowDown"
                  ? (current + 1) % items.length
                  : (current < 1 ? items.length : current) - 1
          event.preventDefault()
          event.stopPropagation()
          items[next]?.focus()
        }}
      >
        {props.children}
      </Dialog.Content>
    </Dialog>
  )
}
