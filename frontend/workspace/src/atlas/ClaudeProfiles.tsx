import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { claudeProfileName } from "@synsci/util/claude-profile"
import { Persist, persisted } from "@/utils/persist"
import { IconX } from "@/atlas/shared/Icon"

export function ClaudeProfiles(props: {
  disabled: boolean
  open: (name: string) => Promise<void>
  close: (opened: boolean) => void
}) {
  const [history, setHistory, , ready] = persisted(
    Persist.global("terminal.claude.names"),
    createStore<{ recent: string[] }>({ recent: [] }),
  )
  const recent = createMemo(() =>
    Array.isArray(history.recent)
      ? history.recent.filter((name) => typeof name === "string" && claudeProfileName.test(name)).slice(0, 8)
      : [],
  )
  const [name, setName] = createSignal("")
  const [error, setError] = createSignal("")
  const [opening, setOpening] = createSignal(false)
  const disabled = () => !ready() || props.disabled || opening()
  const without = (name: string) => recent().filter((label) => label.toLowerCase() !== name.toLowerCase())
  let input!: HTMLInputElement
  onMount(() => input.focus())

  const open = async (name: string) => {
    if (disabled()) return
    if (!claudeProfileName.test(name)) {
      setError("Use up to 32 letters or numbers, with spaces, hyphens or underscores between them.")
      input.focus()
      return
    }
    setOpening(true)
    setError("")
    try {
      await props.open(name)
      setHistory("recent", [name, ...without(name)].slice(0, 8))
      props.close(true)
    } catch (cause) {
      setError(
        cause && typeof cause === "object" && "message" in cause && typeof cause.message === "string"
          ? cause.message
          : "Could not open this profile. Check your local Claude Code installation.",
      )
    } finally {
      setOpening(false)
    }
  }

  return (
    <section
      class="terminal-profiles"
      aria-label="Claude Code profiles"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || opening()) return
        event.preventDefault()
        event.stopPropagation()
        props.close(false)
      }}
    >
      <header>
        <strong>Claude Code profiles</strong>
        <button type="button" disabled={opening()} aria-label="Close profiles" onClick={() => props.close(false)}>
          <IconX size={14} />
        </button>
      </header>
      <p>
        Use <code>/login</code> in the terminal. Each profile keeps its own sign-in across projects on this device.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void open(name().trim())
        }}
      >
        <input
          ref={input}
          aria-label="Profile name"
          placeholder="Profile name, e.g. Lab"
          autocomplete="off"
          maxLength={32}
          disabled={opening()}
          value={name()}
          onInput={(event) => {
            setName(event.currentTarget.value)
            setError("")
          }}
        />
        <button type="submit" disabled={disabled() || !name().trim()}>
          {opening() ? "Opening…" : "Open profile"}
        </button>
      </form>
      <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      <Show when={recent().length}>
        <ul aria-label="Recent profiles">
          <For each={recent()}>
            {(item) => (
              <li>
                <button type="button" disabled={disabled()} onClick={() => void open(item)}>
                  {item}
                </button>
                <button
                  type="button"
                  disabled={disabled()}
                  aria-label={`Forget name ${item}`}
                  title="Forget this name only"
                  onClick={() => setHistory("recent", without(item))}
                >
                  <IconX size={12} />
                </button>
              </li>
            )}
          </For>
        </ul>
        <p>
          Removing a name only hides it here. Use <code>/logout</code> to sign out.
        </p>
      </Show>
    </section>
  )
}
