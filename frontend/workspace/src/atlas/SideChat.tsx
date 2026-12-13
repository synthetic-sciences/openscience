import {
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  useContext,
  type Signal,
} from "solid-js"
import { SessionTabsContext } from "./store/sessionTabs"
import { useNavigate } from "@solidjs/router"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useLocal } from "@/context/local"
import { usePrompt } from "@/context/prompt"
import { modelDisplayName, modelFunding } from "@/context/model-catalog"
import { submitComposerPrompt } from "@/components/prompt-runtime"
import { Identifier } from "@/utils/id"
import { projectPathname } from "@/utils/project-route"
import { IconArrowUp, IconExpand, IconMessageSquare } from "./shared/Icon"
import {
  belongsToChat,
  chatText,
  checkChat,
  createChat,
  mainChatID,
  sideChatID,
  SubagentChat,
  type ChatScope,
} from "./side-chat"
import "./SideChat.css"

// Keep unsent edits across inspector tab switches, never in persistent browser storage.
type Draft = { text: string; sending?: boolean }
const drafts = new Map<string, Signal<Draft>>()

export function SideChat(props: { sessionID?: string; onNavigate?: () => void }) {
  const sdk = useSDK()
  const sync = useSync()
  const navigate = useNavigate()
  const prompt = usePrompt()
  const scope = createMemo(() => {
    const primary = mainChatID(props.sessionID) ?? props.sessionID
    const id = sideChatID(primary)
    const projectID = sdk.projectID ?? sync.data.project
    if (!primary || !id || !projectID || !sdk.directory) return
    return { primary, id, projectID, directory: sdk.directory, server: sdk.url, full: id === props.sessionID }
  })
  return (
    <section class="side-chat" aria-label="Side chat">
      <Show when={scope()} keyed fallback={<p class="side-chat__note">Start a conversation to use Side chat.</p>}>
        {(owner) => (
          <Thread
            scope={owner}
            full={owner.full}
            draftKey={JSON.stringify([owner.server, owner.projectID, owner.directory, owner.id])}
            quote={(text) => {
              if (!prompt.quote(owner.primary, text)) return false
              props.onNavigate?.()
              return true
            }}
            open={(id) => {
              props.onNavigate?.()
              navigate(projectPathname(sdk.scope, id))
            }}
          />
        )}
      </Show>
    </section>
  )
}

function Thread(props: {
  scope: ChatScope
  full: boolean
  draftKey: string
  quote: (text: string) => boolean
  open: (id: string) => void
}) {
  const sdk = useSDK()
  const sync = useSync()
  const local = useLocal()
  const owner = props.scope
  const id = owner.id
  const client = sdk.client
  const key = props.draftKey
  const [state, setState] = createSignal<"loading" | "empty" | "ready" | "error">("loading")
  const [parent, setParent] = createSignal<string>()
  const editor = drafts.get(key) ?? createSignal<Draft>({ text: "" })
  const [draft, setDraft] = editor
  const sending = () => !!draft().sending
  const [stopping, setStopping] = createSignal(false)
  const [error, setError] = createSignal("")
  let field: HTMLTextAreaElement | undefined
  let negotiation: AbortController | undefined
  let disposed = false
  let follow = true
  const current = () => !disposed && sdk.client === client
  const ready = () => state() === "ready"
  const working = () => ready() && (sync.data.session_status[id]?.type ?? "idle") !== "idle"
  const approval = () => ready() && !!(sync.data.permission[id]?.length || sync.data.question[id]?.length)
  const messages = createMemo(() => {
    if (!ready() || props.full) return []
    const revert = sync.session.get(id)?.revert?.messageID
    return (sync.data.message[id] ?? []).filter(
      (message) => message.sessionID === id && (!revert || message.id < revert),
    )
  })
  const model = () => local.model.current()
  const modelLabel = createMemo(() => {
    const selected = model()
    if (!selected) return "Choose a model in the main chat"
    const route = modelFunding({
      providerID: selected.provider.id,
      credential: selected.provider.source,
      billing: sync.data.config.billing?.llm,
    })
    return [modelDisplayName(selected.name, selected.provider.id, selected.id), route ?? selected.provider.name].join(
      " · ",
    )
  })
  const canSend = () =>
    !!draft().text.trim() &&
    !!model() &&
    !!local.agent.current() &&
    !working() &&
    !sending() &&
    !stopping() &&
    !approval() &&
    (ready() || state() === "empty")

  const load = async () => {
    setState("loading")
    setError("")
    try {
      const exists = await checkChat(client, owner)
      if (!current()) return
      if (exists && !props.full) await sync.session.sync(id, { refresh: true })
      if (current()) setState(exists ? "ready" : "empty")
    } catch (error) {
      if (!current()) return
      if (error instanceof SubagentChat) setParent(error.parentID)
      setState("error")
    }
  }

  onMount(() => {
    void load()
    const remove = sdk.event.on("session.deleted", ({ properties }) => {
      if (properties.info.id === owner.primary || properties.info.id === id) setState("error")
    })
    const update = sdk.event.on("session.updated", ({ properties }) => {
      const info = properties.info
      if ((info.id === id || info.id === owner.primary) && !belongsToChat(info, owner, info.id)) setState("error")
    })
    const created = sdk.event.on("session.created", ({ properties }) => {
      if (state() === "empty" && properties.info.id === id && !sending()) void load()
    })
    onCleanup(() => {
      remove()
      update()
      created()
    })
  })
  onCleanup(() => {
    disposed = true
    negotiation?.abort()
  })

  const tabs = useContext(SessionTabsContext)
  const receipt = createMemo(() => {
    if (!tabs || !ready() || working() || props.full) return
    const latest = messages().at(-1)
    if (latest?.role !== "assistant" || !latest.time.completed) return
    const chat = sync.session.get(id)
    if (chat && belongsToChat(chat, owner, id)) return chat.time.updated
  })
  // A mounted pane may be hidden or scrolled back in history. Only acknowledge
  // a finished reply once its end is actually on screen in the active document.
  const observeEnd = (el: HTMLElement, updated: number) => {
    const observer = new IntersectionObserver((entries) => {
      if (!current() || document.hidden || !el.isConnected || !entries.at(-1)?.isIntersecting) return
      if (receipt() === updated) tabs?.markRead(id, updated)
    })
    const watch = () => {
      observer.disconnect()
      if (!document.hidden) observer.observe(el)
    }
    document.addEventListener("visibilitychange", watch)
    watch()
    onCleanup(() => {
      observer.disconnect()
      document.removeEventListener("visibilitychange", watch)
    })
  }

  const viewport = (el: HTMLDivElement) => {
    const followEnd = () => {
      if (follow) el.scrollTop = el.scrollHeight
    }
    const observer = new ResizeObserver(followEnd)
    onMount(() => {
      if (el.firstElementChild) observer.observe(el.firstElementChild)
      followEnd()
    })
    onCleanup(() => observer.disconnect())
  }

  const edit = (text: string) => {
    setDraft({ text })
    drafts.delete(key)
    if (text) drafts.set(key, editor)
    if (drafts.size > 32) drafts.delete(drafts.keys().next().value!)
  }

  const send = async () => {
    if (!canSend()) return
    field?.focus({ preventScroll: true })
    const selected = model()!
    const pending = { text: draft().text, sending: true }
    const text = pending.text.trim()
    const route = { providerID: selected.provider.id, modelID: selected.id }
    const source = selected.provider.source
    const agent = local.agent.current()!.name
    const sameRoute = () =>
      model()?.id === route.modelID &&
      model()?.provider.id === route.providerID &&
      model()?.provider.source === source &&
      local.agent.current()?.name === agent
    const variant = local.model.variant.prompt()
    const tier = local.model.tier.prompt()
    const context = local.model.context.prompt()
    const controller = new AbortController()
    negotiation = controller
    setDraft(pending)
    setError("")
    follow = true
    try {
      const exists = await checkChat(client, owner)
      if (!current() || controller.signal.aborted || state() === "error") return
      if (!exists) {
        if (ready()) throw new Error("Conversation changed")
        await createChat(client, owner)
      }
      if (!current() || controller.signal.aborted || state() === "error") return
      setState("ready")
      if (working() || approval()) return
      if (!sameRoute()) return setError("The selected model changed. Review it before sending.")
      await submitComposerPrompt(
        client,
        {
          sessionID: id,
          agent,
          model: route,
          variant,
          tier,
          context,
          effort: "normal",
          delegation: false,
          messageID: Identifier.after("message", messages().at(-1)?.id),
          parts: [{ id: Identifier.ascending("part"), type: "text", text }],
        },
        controller.signal,
        () => {
          if (!current() || !ready() || !sameRoute()) throw new Error("Conversation changed")
          negotiation = undefined
        },
      )
      // A tab switch can remount this editor before the request settles.
      if (draft() === pending) {
        if (drafts.get(key) === editor) drafts.delete(key)
        setDraft({ text: "" })
      }
      if (!current()) return
      void sync.session
        .sync(id, { refresh: true })
        .catch(() => setError("Open the full chat to check the latest reply."))
    } catch {
      if (current() && !controller.signal.aborted)
        setError("Couldn’t confirm delivery. Check the chat before sending again.")
    } finally {
      negotiation = undefined
      if (draft() === pending) setDraft({ text: pending.text })
    }
  }

  const open = async () => {
    const valid = await checkChat(client, owner).catch(() => false)
    if (!current()) return
    if (!valid) return setState("error")
    props.open(props.full ? owner.primary : id)
  }

  const stop = async () => {
    if (stopping()) return
    if (negotiation) return negotiation.abort()
    setStopping(true)
    try {
      if (!(await checkChat(client, owner))) throw new Error("Missing side chat")
      if (!current()) return
      const response = await client.session.abort({ sessionID: id })
      if (!response.data) throw new Error("Stop failed")
    } catch {
      if (current()) setError("Couldn’t stop the reply. Try again in the full chat.")
    } finally {
      setStopping(false)
    }
  }

  return (
    <Switch>
      <Match when={state() === "loading"}>
        <p class="side-chat__note" role="status">
          Opening side chat…
        </p>
      </Match>
      <Match when={parent()}>
        {(id) => (
          <div class="side-chat__note">
            <p>Side chat is available from the conversation that started this task.</p>
            <button type="button" onClick={() => props.open(id())}>
              Open parent conversation
            </button>
          </div>
        )}
      </Match>
      <Match when={state() === "error" || (props.full && !ready())}>
        <div class="side-chat__note">
          <p role="alert">
            This conversation is unavailable. Check the project or restore the chat if it was archived.
          </p>
          <button type="button" onClick={() => void load()}>
            Try again
          </button>
        </div>
      </Match>
      <Match when={props.full}>
        <div class="side-chat__note">
          <p>You’re viewing the full side chat.</p>
          <button type="button" onClick={() => void open()}>
            Back to main chat
          </button>
        </div>
      </Match>
      <Match when={true}>
        <header>
          <strong>Side chat</strong>
          <Show when={ready()}>
            <button type="button" title="Open full chat" aria-label="Open full chat" onClick={() => void open()}>
              <IconExpand />
            </button>
          </Show>
        </header>
        <div
          ref={viewport}
          class="side-chat__scroll atlas-scroll"
          onScroll={(event) => {
            const el = event.currentTarget
            follow = el.scrollHeight - el.scrollTop - el.clientHeight < 48
          }}
        >
          <div class="side-chat__messages" role="log" aria-label="Side chat messages" aria-live="polite">
            <Show when={!messages().length && !sending() && !working()}>
              <div class="side-chat__note">
                <IconMessageSquare size={20} />
                <strong>Ask a separate question</strong>
                <p>Saved in this project with its own history. Messages from the main chat aren’t included.</p>
              </div>
            </Show>
            <For each={messages()}>
              {(message) => {
                const text = createMemo(() => chatText(id, message, sync.data.part[message.id] ?? []))
                const failure = () => message.role === "assistant" && message.error
                let body: HTMLSpanElement | undefined
                const quote = () => {
                  if (!current() || !ready() || !body || !messages().some((item) => item.id === message.id)) return
                  const selection = window.getSelection()
                  const excerpt =
                    selection &&
                    !selection.isCollapsed &&
                    body.contains(selection.anchorNode) &&
                    body.contains(selection.focusNode)
                      ? selection.toString().trim()
                      : ""
                  setError(props.quote(excerpt || text()) ? "" : "Return to the chat composer before adding a quote.")
                }
                return (
                  <>
                    <Show when={text()}>
                      <div class="side-chat__message" data-role={message.role}>
                        <span class="sr-only">{message.role === "user" ? "You" : "Assistant"}</span>
                        <span class="side-chat__text" ref={body}>
                          {text()}
                        </span>
                        <Show when={message.role === "assistant" && message.time?.completed && !failure()}>
                          <button
                            type="button"
                            class="side-chat__quote"
                            title="Quote this reply or the selected text in your main draft"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={quote}
                          >
                            <IconMessageSquare size={14} /> Quote in main chat
                          </button>
                        </Show>
                      </div>
                    </Show>
                    <Show when={failure()}>
                      {(reason) => (
                        <p role="status">
                          {reason().name === "MessageAbortedError"
                            ? "Stopped"
                            : "Reply interrupted. Open full chat for details."}
                        </p>
                      )}
                    </Show>
                  </>
                )
              }}
            </For>
            <Show when={(working() || sending()) && !approval()}>
              <p role="status">{stopping() ? "Stopping…" : sending() ? "Sending…" : "Working…"}</p>
            </Show>
          </div>
          <Show when={receipt()} keyed>
            {(updated) => (
              <div
                ref={(el) => observeEnd(el, updated)}
                aria-hidden="true"
                style={{ height: "1px", "margin-top": "-1px" }}
              />
            )}
          </Show>
        </div>
        <Show when={approval()}>
          <button class="side-chat__review" type="button" onClick={() => void open()}>
            Review request in full chat <IconExpand size={14} />
          </button>
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <form
          data-focus-frame=""
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          <textarea
            data-side-chat-input=""
            aria-label="Message side chat"
            placeholder="Message side chat"
            rows={2}
            ref={field}
            value={draft().text}
            readOnly={sending()}
            onInput={(event) => edit(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.isComposing || event.key !== "Enter" || event.shiftKey || event.altKey) return
              event.preventDefault()
              event.stopPropagation()
              if (!event.repeat) void send()
            }}
          />
          <footer>
            <span title={modelLabel()}>{modelLabel()}</span>
            <Show
              when={working() || sending()}
              fallback={
                <button type="submit" aria-label="Send side chat message" disabled={!canSend()}>
                  <IconArrowUp size={18} />
                </button>
              }
            >
              <button type="button" aria-label="Stop side chat" disabled={stopping()} onClick={() => void stop()}>
                <span class="side-chat__stop" />
              </button>
            </Show>
          </footer>
        </form>
      </Match>
    </Switch>
  )
}
