import { createEffect, createMemo, createUniqueId, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLocal } from "@/context/local"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { modelDisplayName } from "@/context/model-catalog"
import { delegationSettings, type CapabilityPreferences } from "@/components/prompt-capabilities"
import { Identifier } from "@/utils/id"
import { IconPlus, IconX } from "./shared/Icon"
import { isRunning } from "./background-tasks"

export function NewBackgroundTask(props: { sessionID: string }) {
  const local = useLocal()
  const sync = useSync()
  const sdk = useSDK()
  const client = sdk.client
  const id = props.sessionID
  const formID = createUniqueId()
  const [state, set] = createStore({ open: false, brief: "", agent: "", posting: false, error: "", accepted: "" })
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const agents = createMemo(() => (sync.data.agent ?? []).filter((agent) => agent.mode === "subagent" && !agent.hidden))
  const selected = () => state.agent || agents().find((agent) => agent.name === "explore")?.name || agents()[0]?.name
  const worker = () => agents().find((agent) => agent.name === selected())
  const model = () => local.model.current()
  const busy = () => isRunning(sync.data.session_status[id])
  const root = () => sync.session.get(id)
  const canStart = () => !!state.brief.trim() && !!model() && !!worker() && !state.posting && !busy()
  let field: HTMLTextAreaElement | undefined
  let trigger: HTMLButtonElement | undefined
  const toggle = () => {
    if (state.posting) return
    set({ open: !state.open, error: "" })
    queueMicrotask(() => (state.open ? field : trigger)?.focus({ preventScroll: true }))
  }

  // Reuse the same receipt if the network dropped after accepting the brief.
  let attempt: { key: string; messageID: string } | undefined
  const submit = async () => {
    const route = model()
    const agent = worker()
    if (!canStart() || !route || !agent) return
    const message = state.brief.trim()
    const signal = lifetime.signal
    set({ posting: true, error: "", accepted: "" })
    try {
      const [capabilities, preferences] = await Promise.all([
        client.runtime.capabilities({}, { signal, throwOnError: false }),
        sdk.request("/settings/preferences", { signal }),
      ])
      if (!capabilities.data?.backgroundTasks)
        return set("error", "Update the connected server to start background tasks.")
      if (!preferences.ok) return set("error", "Couldn't check worker settings. Try again.")
      const settings = delegationSettings((await preferences.json()) as CapabilityPreferences)
      if (signal.aborted || client !== sdk.client) return
      if (
        busy() ||
        model()?.id !== route.id ||
        model()?.provider.id !== route.provider.id ||
        worker()?.name !== agent.name
      )
        return set("error", "The chat or model changed. Check the task before starting.")
      const request = {
        sessionID: id,
        backgroundAgent: agent.name,
        message,
        effort: "normal" as const,
        delegation: settings.level !== "off",
        delegationSettings: settings,
        model: { providerID: route.provider.id, modelID: route.id },
        variant: local.model.variant.prompt(),
        tier: local.model.tier.prompt(),
        context: local.model.context.prompt(),
      }
      const key = JSON.stringify(request)
      if (attempt?.key !== key)
        attempt = { key, messageID: Identifier.after("message", sync.data.message[id]?.at(-1)?.id) }
      const messageID = attempt.messageID
      const reply = await client.runtime.prompt(
        { ...request, messageID, requestID: messageID },
        { signal, throwOnError: false },
      )
      if (signal.aborted) return
      if (!reply.data) {
        if (reply.response?.status === 409)
          return set("error", "The main chat is busy. Check the task list before retrying.")
        if (reply.response?.status === 400) return set("error", "The selected worker isn't available for this chat.")
        throw new Error("No receipt")
      }
      attempt = undefined
      const inForm = field?.form?.contains(document.activeElement)
      set({ brief: "", open: false, accepted: messageID })
      if (inForm) queueMicrotask(() => trigger?.focus({ preventScroll: true }))
    } catch {
      if (!signal.aborted) set("error", "Couldn't confirm the task. Check the list or retry this brief.")
    } finally {
      if (!signal.aborted) set("posting", false)
    }
  }

  createEffect(() => {
    if (!state.accepted) return
    const timer = setTimeout(() => set("accepted", ""), 20_000)
    onCleanup(() => clearTimeout(timer))
  })
  const receipt = createMemo(() => {
    if (!state.accepted) return
    const wrapper = sync.data.message[id]?.find((item) => item.role === "assistant" && item.parentID === state.accepted)
    if (wrapper?.role === "assistant" && wrapper.error) return "Task failed to start. Open the main chat for details."
    const part = wrapper && sync.data.part[wrapper.id]?.find((item) => item.type === "tool" && item.tool === "task")
    if (part?.type === "tool" && part.state.status === "completed") return
    if (part?.type === "tool" && part.state.status === "error")
      return "Task failed to start. Open the main chat for details."
    if (sync.data.permission[id]?.length || sync.data.question[id]?.length) return "Check the main chat for a request."
    return "Brief submitted. Check the main chat for progress."
  })

  return (
    <Show when={root() && !root()?.parentID && !root()?.time.archived}>
      <button
        ref={trigger}
        type="button"
        class="task-new"
        aria-expanded={state.open}
        aria-controls={formID}
        disabled={state.posting}
        onClick={toggle}
      >
        <Show
          when={state.open}
          fallback={
            <>
              <IconPlus /> New task
            </>
          }
        >
          <IconX /> Close
        </Show>
      </button>
      <Show when={state.open}>
        <form
          id={formID}
          aria-label="New background task"
          class="task-form"
          data-focus-frame=""
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
          onKeyDown={(event) => {
            if (event.isComposing) return
            if (event.key === "Escape") {
              event.stopPropagation()
              event.preventDefault()
              toggle()
            }
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              if (!event.repeat) void submit()
            }
          }}
        >
          <textarea
            ref={field}
            aria-label="Task brief"
            placeholder="What should the agent work on?"
            rows={3}
            maxLength={32000}
            value={state.brief}
            readOnly={state.posting}
            onInput={(event) => set("brief", event.currentTarget.value)}
          />
          <div class="task-form__actions">
            <select
              aria-label="Worker"
              title={worker()?.description}
              disabled={state.posting || !agents().length}
              onChange={(event) => set("agent", event.currentTarget.value)}
            >
              <For each={agents()} fallback={<option>No workers</option>}>
                {(agent) => (
                  <option value={agent.name} selected={selected() === agent.name}>
                    {agent.name}
                  </option>
                )}
              </For>
            </select>
            <button type="submit" disabled={!canStart()}>
              {state.posting ? "Starting…" : "Start task"}
            </button>
          </div>
          <p>
            <Show when={model()} fallback="Choose a model in the main chat.">
              {(route) =>
                busy()
                  ? "Wait for the main chat to finish before starting another task."
                  : "Uses your worker settings. The result returns to " +
                    modelDisplayName(route().name, route().provider.id, route().id) +
                    " in the main chat. Both can use credits."
              }
            </Show>
          </p>
          <Show when={state.error}>
            <p role="alert">{state.error}</p>
          </Show>
        </form>
      </Show>
      <Show when={!state.open && receipt()}>
        {(text) => (
          <p class="task-receipt" role="status">
            {text()}
          </p>
        )}
      </Show>
    </Show>
  )
}
