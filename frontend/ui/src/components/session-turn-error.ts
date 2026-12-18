import type { AssistantMessage } from "@synsci/sdk/v2"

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
