import { expect, test } from "bun:test"
import type { AssistantMessage } from "@synsci/sdk/v2"
import { cutOffNote } from "./session-turn-error"

const message = (id: string, text?: string) =>
  ({
    id,
    role: "assistant",
    ...(text ? { error: { name: "MessageAbortedError", data: { message: text } } } : {}),
  }) as unknown as AssistantMessage

test("an answer that a newer one replaces says why it stopped", () => {
  const reason = "OpenScience stopped before this answer was finished."
  expect(cutOffNote(message("msg_1", reason), "msg_2")).toBe(reason)
  // The end of the turn is shown on its own.
  expect(cutOffNote(message("msg_2", reason), "msg_2")).toBeUndefined()
  expect(cutOffNote(message("msg_1"), "msg_2")).toBeUndefined()
})
