import type { AssistantMessage } from "@synsci/sdk/v2"
import { sessionErrorDisplay } from "./tool-display"

/** The runtime compacts and retries this rejection by itself. */
export function recoverable(error: AssistantMessage["error"]) {
  return error?.name === "MessageContextWindowError"
}

/** The error a turn ended on. An earlier one the turn carried on from is
 * history, and a size rejection is not a failure while its retry is running.
 * `messages` includes compaction replies: a compaction that failed is why the
 * turn stopped. */
export function turnError(messages: AssistantMessage[], live: boolean) {
  const error = messages.at(-1)?.error
  return live && recoverable(error) ? undefined : error
}

/** Why an earlier answer of the turn stops in the middle: OpenScience stopped,
 * and a newer answer to the same question follows. The turn's own ending is
 * shown by `turnError`. */
export function cutOffNote(message: AssistantMessage, newest?: string) {
  if (message.id === newest || !message.error) return
  const display = sessionErrorDisplay(message.error)
  return display.reason === "interrupted" ? display.message : undefined
}

/** The answers to copy: a newer one repeats the text of a cut-off one. */
export function wholeAnswers(messages: AssistantMessage[]) {
  return messages.filter((message) => !cutOffNote(message, messages.at(-1)?.id))
}
