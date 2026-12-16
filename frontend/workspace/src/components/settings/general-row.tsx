import { Show, type Component, type JSX } from "solid-js"

interface SettingsRowProps {
  title: string
  description?: JSX.Element
  children: JSX.Element
}

export const SettingsRow: Component<SettingsRowProps> = (props) => {
  return (
    <div class="settings-row settings-row--general justify-between">
      <div class="flex min-w-0 flex-1 basis-[220px] flex-col gap-0.5">
        <span class="text-14-medium text-text-strong">{props.title}</span>
        <Show when={props.description}>
          <span class="text-12-regular text-text-weak">{props.description}</span>
        </Show>
      </div>
      <div class="ml-auto max-w-full flex-shrink-0">{props.children}</div>
    </div>
  )
}
