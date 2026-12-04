/**
 * A message another part of the workspace sends for the person, through the
 * conversation's composer and its normal send path (the model, agent and
 * settings the person chose; the message shows as theirs). The composer's own
 * draft is left as it is. The Browser pane's "Hand back and continue" uses it.
 */
export const COMPOSER_SEND_EVENT = "openscience:composer-send"

export interface ComposerSend {
  sessionID: string
  text: string
}

/** Asks the conversation's composer to send `text`; false when no composer of that conversation took it. */
export function sendFromComposer(sessionID: string, text: string) {
  const event = new CustomEvent<ComposerSend>(COMPOSER_SEND_EVENT, { detail: { sessionID, text }, cancelable: true })
  return !globalThis.dispatchEvent(event)
}

/**
 * The composer's side: `send(text)` runs for a request naming `sessionID()`,
 * once, by the first composer of that conversation. Returns the remover.
 */
export function listenComposerSend(sessionID: () => string | undefined, send: (text: string) => void) {
  const listener = (event: Event) => {
    if (!(event instanceof CustomEvent) || event.defaultPrevented) return
    const detail = event.detail as Partial<ComposerSend> | undefined
    const id = sessionID()
    if (!id || detail?.sessionID !== id || typeof detail.text !== "string" || !detail.text.trim()) return
    event.preventDefault()
    send(detail.text)
  }
  globalThis.addEventListener(COMPOSER_SEND_EVENT, listener)
  return () => globalThis.removeEventListener(COMPOSER_SEND_EVENT, listener)
}
