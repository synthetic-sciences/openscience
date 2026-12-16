import { Popover } from "@kobalte/core/popover"
import { createEffect, createSignal, Index, on, onCleanup, Show } from "solid-js"
import { IconMoreH } from "@/atlas/shared/Icon"
import type { VisualBridge } from "./bridge"

export type BrowserItem = {
  id: string
  label: string
  detail?: string
  icon: typeof IconMoreH
  disabled?: boolean
  select: () => void
  title?: string
  ariaLabel?: string
  expanded?: boolean
  pressed?: boolean
  shortcuts?: string
}

export function BrowserMenu(props: {
  scope: string
  active?: boolean
  busy?: boolean
  profile?: string
  popup?: VisualBridge["browserMenu"]
  groups: BrowserItem[][]
}) {
  const [open, setOpen] = createSignal(false)
  let trigger: HTMLButtonElement | undefined
  let acted = false
  let generation = 0
  const close = () => {
    acted = true
    trigger?.focus()
    setOpen(false)
  }
  const cancel = () => {
    generation++
    if (open()) void props.popup?.(null).catch(() => {})
    setOpen(false)
  }
  createEffect(on([() => props.scope, () => props.active], cancel))
  onCleanup(cancel)

  // A DOM popup overlapping a WebContentsView would detach the page. Let the
  // window draw this menu above both surfaces. Only send labels and availability.
  const popup = props.popup
  const attributes = () => ({
    class: "visual-pane__icon-button browser-menu-trigger",
    "aria-label": "Browser menu",
    title: props.profile ? `Browser menu · ${props.profile}` : "Browser menu",
    "data-busy": props.busy || undefined,
    "data-profile": props.profile?.[0],
  })
  if (popup) {
    const show = async () => {
      if (open()) return cancel()
      if (!trigger || props.active === false) return
      const request = ++generation
      const box = trigger.getBoundingClientRect()
      const groups = props.groups.filter((group) => group.length)
      const items = groups.flat()
      setOpen(true)
      const index = await popup({
        x: Math.max(0, box.right - 200),
        y: box.bottom + 5,
        groups: groups.map((group) =>
          group.map((item) => ({
            label: item.detail ? `${item.label} ${item.detail}` : item.label,
            enabled: !item.disabled,
          })),
        ),
      }).catch(() => null)
      if (request !== generation) return
      setOpen(false)
      const picked = index === null ? undefined : items[index]
      if (!picked || picked.disabled) return
      // Downloads, permissions and control can change while the menu is open.
      // Resolve by action, never by the new position of an item.
      const current = props.groups.flat().find((item) => item.id === picked.id)
      if (current && !current.disabled) current.select()
    }
    return (
      <button ref={trigger} type="button" {...attributes()} aria-haspopup="menu" aria-expanded={open()} onClick={show}>
        <IconMoreH size={17} />
      </button>
    )
  }

  return (
    <Popover
      placement="bottom-end"
      gutter={5}
      open={open()}
      onOpenChange={(value) => {
        if (value) acted = false
        setOpen(value)
      }}
    >
      <Popover.Trigger ref={trigger} {...attributes()}>
        <IconMoreH size={17} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          class="browser-menu"
          aria-label="Browser menu"
          onCloseAutoFocus={(event) => {
            if (acted) event.preventDefault()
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
          <Index each={props.groups}>
            {(group) => (
              <div class="browser-menu-group">
                <Index each={group()}>
                  {(item) => (
                    <button
                      type="button"
                      classList={{ "visual-pane__saved-toggle": item().id === "saved" }}
                      aria-label={item().ariaLabel}
                      aria-pressed={item().pressed}
                      aria-expanded={item().expanded}
                      aria-keyshortcuts={item().shortcuts}
                      title={item().title}
                      disabled={item().disabled}
                      onClick={() => {
                        const action = item()
                        close()
                        action.select()
                      }}
                    >
                      {item().icon({ size: 16 })}
                      {item().label}
                      <Show when={item().detail}>{(detail) => <span>{detail()}</span>}</Show>
                    </button>
                  )}
                </Index>
              </div>
            )}
          </Index>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  )
}
