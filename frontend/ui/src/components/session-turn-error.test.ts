import { expect, test } from "bun:test"
import type { AssistantMessage } from "@synsci/sdk/v2"
import { cutOffNote, wholeAnswers } from "./session-turn-error"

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

test("a copy leaves out the answers that a crash cut off", () => {
  const reason = "OpenScience stopped before this answer was finished."
  const whole = message("msg_3")
  expect(wholeAnswers([message("msg_1", reason), message("msg_2", reason), whole])).toEqual([whole])
  // A cut-off answer that nothing replaced is still the answer to copy.
  const last = message("msg_2", reason)
  expect(wholeAnswers([message("msg_1"), last])).toEqual([message("msg_1"), last])
})
