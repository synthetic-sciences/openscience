import { createMemo, For, Show } from "solid-js"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useSync } from "@/context/sync"
import { publicContextAvailable } from "@/pages/public-contexts"
import { uiStore } from "./store/ui"
import { useBackgroundTaskCount } from "./BackgroundTasks"
import { changeSummary } from "./changes"
import {
  IconActivity,
  IconBookOpen,
  IconClock,
  IconCpu,
  IconEdit,
  IconFolder,
  IconMessageSquare,
  IconPlus,
  IconSplit,
  IconTerminal,
  IconVisual,
} from "./shared/Icon"
import "./work-menu.css"

const views = [
  { id: "changes", command: "session.changes", label: "Changes", icon: IconEdit },
  { id: "visual", command: "session.browser", label: "Browser", icon: IconVisual },
  { id: "files", command: "project.files", label: "Files", icon: IconFolder },
  { id: "terminal", command: "terminal.toggle", label: "Terminal", icon: IconTerminal },
  { id: "sidechat", command: "session.sidechat", label: "Side chat", icon: IconMessageSquare },
  { id: "tasks", command: "session.tasks", label: "Background tasks", icon: IconClock },
  { id: "kernels", command: "project.compute", label: "Compute", icon: IconCpu },
  { id: "references", command: "session.browser-references", label: "Browser references", icon: IconBookOpen },
  { id: "autoresearch", command: "project.autoresearch", label: "Autoresearch", icon: IconActivity },
] as const

export function WorkMenu(props: { launcher?: boolean; sessionID?: string }) {
  const commands = useCommand()
  const language = useLanguage()
  const sync = useSync()
  const running = useBackgroundTaskCount(() => props.sessionID)
  const totals = createMemo(() => {
    const id = props.sessionID
    if (!id) return
    const diffs = sync.data.session_diff[id]
    return diffs ? changeSummary(diffs) : sync.session.get(id)?.summary
  })
  const label = () => (props.launcher ? "Open side panel" : "Add side tab")
  const focus = { moved: false }
  return (
    <DropdownMenu placement={props.launcher ? "bottom-end" : "bottom-start"} gutter={5}>
      <DropdownMenu.Trigger
        class="work-menu-trigger"
        data-launcher={props.launcher || undefined}
        aria-label={label()}
        title={label()}
      >
        <Show when={props.launcher} fallback={<IconPlus size={18} />}>
          <IconSplit size={17} />
          <Show when={running() > 0}>
            <span class="work-menu-running">{running()}</span>
          </Show>
        </Show>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          class="work-menu"
          aria-label="Open in side panel"
          onCloseAutoFocus={(event) => {
            if (focus.moved) event.preventDefault()
            focus.moved = false
          }}
        >
          <For each={views.filter((view) => publicContextAvailable(view.id))}>
            {(view) => {
              const name = () => (view.id === "visual" ? language.t("session.context.browser") : view.label)
              return (
                <>
                  <Show when={view.id === "sidechat" || view.id === "kernels"}>
                    <DropdownMenu.Separator />
                  </Show>
                  <DropdownMenu.Item
                    textValue={name()}
                    aria-current={
                      uiStore.activeWorkTab() === "view:" + view.id && uiStore.rightPaneOpen() ? "page" : undefined
                    }
                    onSelect={() => {
                      focus.moved = true
                      commands.trigger(view.command)
                    }}
                  >
                    <view.icon size={18} strokeWidth={1.5} />
                    <DropdownMenu.ItemLabel>{name()}</DropdownMenu.ItemLabel>
                    <Show when={view.id === "tasks" && running() > 0}>
                      <span class="work-menu-meta">{running()} running</span>
                    </Show>
                    <Show when={view.id === "changes" && totals()}>
                      {(sum) => (
                        <>
                          <Show when={sum().additions > 0}>
                            <span class="work-menu-add">+{sum().additions.toLocaleString()}</span>
                          </Show>
                          <Show when={sum().deletions > 0}>
                            <span class="work-menu-remove">−{sum().deletions.toLocaleString()}</span>
                          </Show>
                        </>
                      )}
                    </Show>
                    <Show when={commands.keybind(view.command)}>{(keys) => <kbd>{keys()}</kbd>}</Show>
                  </DropdownMenu.Item>
                </>
              )
            }}
          </For>
          <Show when={commands.options.some((option) => option.id === "workspace.reopen" && !option.disabled)}>
            <DropdownMenu.Separator />
            <DropdownMenu.Item onSelect={() => commands.trigger("workspace.reopen")}>
              <IconClock size={18} strokeWidth={1.5} />
              <DropdownMenu.ItemLabel>Reopen closed tab</DropdownMenu.ItemLabel>
              <Show when={commands.keybind("workspace.reopen")}>{(keys) => <kbd>{keys()}</kbd>}</Show>
            </DropdownMenu.Item>
          </Show>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  )
}
