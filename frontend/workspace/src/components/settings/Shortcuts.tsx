import { batch, createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@synsci/ui/button"
import { formatKeybind, recordShortcut, shortcutConflicts, workspaceShortcuts } from "@/context/command"
import { useSettings } from "@/context/settings"
import { publicContextAvailable } from "@/pages/public-contexts"
import { Section } from "./_shared"

export function Shortcuts() {
  const settings = useSettings()
  const actions = Object.entries(workspaceShortcuts).filter(
    ([id]) => id !== "session.browser" || publicContextAvailable("visual"),
  )
  const [state, set] = createStore({ id: "project.files", listening: false, proposed: "", hint: "" })
  const initial = () => workspaceShortcuts[state.id].keybind ?? "none"
  const current = () => settings.keybinds.get(state.id) ?? initial()
  const conflicts = createMemo(() => shortcutConflicts(state.id, state.proposed, settings.keybinds.get))
  const stage = (proposed = "") => set({ listening: false, proposed, hint: "" })
  const apply = () => {
    if (!state.proposed) return
    batch(() => {
      for (const conflict of conflicts()) settings.keybinds.set(conflict.id, conflict.remaining)
      if (state.proposed === initial()) settings.keybinds.reset(state.id)
      else settings.keybinds.set(state.id, state.proposed)
      stage()
    })
  }
  const record = (event: KeyboardEvent) => {
    if (!state.listening || event.key === "Tab") return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat || ["Meta", "Control", "Alt", "Shift"].includes(event.key)) return
    if (event.key === "Escape") return stage()
    const value = recordShortcut(event)
    if (!value)
      return set(
        "hint",
        "Choose another combination with Control or Command. Keep editing and navigation shortcuts free.",
      )
    stage(value)
  }
  return (
    <Section
      id="keyboard-shortcuts"
      title="Keyboard shortcuts"
      description="Choose an action and record a shortcut for this device."
    >
      <div class="settings-card">
        <div class="settings-row shortcut-controls">
          <select
            aria-label="Shortcut action"
            value={state.id}
            onChange={(event) => {
              stage()
              set("id", event.currentTarget.value)
            }}
          >
            <For each={actions}>{([id, action]) => <option value={id}>{action.title}</option>}</For>
          </select>
          <button
            type="button"
            class="shortcut-key"
            aria-label="Record shortcut"
            aria-pressed={state.listening}
            data-recording-shortcut={state.listening ? "true" : undefined}
            data-dialog-escape-scope={state.listening ? "true" : undefined}
            onKeyDown={record}
            onBlur={() => {
              if (state.listening) stage()
            }}
            onClick={(event) => {
              event.currentTarget.focus()
              set({ listening: !state.listening, proposed: "", hint: "" })
            }}
          >
            {state.listening ? "Press keys…" : formatKeybind(state.proposed || current()) || "Unassigned"}
          </button>
          <Show
            when={state.proposed || state.listening}
            fallback={
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  onClick={() => stage("none")}
                  disabled={current() === "none"}
                >
                  Clear
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  onClick={() => stage(initial())}
                  disabled={current() === initial()}
                >
                  Reset
                </Button>
              </>
            }
          >
            <Button type="button" variant="ghost" size="small" onClick={() => stage()}>
              Cancel
            </Button>
            <Show when={state.proposed}>
              <Button type="button" variant="primary" size="small" onClick={apply}>
                {conflicts().length ? "Move shortcut" : "Save shortcut"}
              </Button>
            </Show>
          </Show>
        </div>
        <Show when={state.listening || conflicts().length > 0}>
          <p role="status" class="shortcut-note">
            {state.listening
              ? state.hint || "Hold Control or Command and press a key. Escape cancels."
              : "Already assigned to " +
                conflicts()
                  .map((item) => item.title)
                  .join(", ") +
                ". Moving it removes that binding from the previous action."}
          </p>
        </Show>
      </div>
    </Section>
  )
}
