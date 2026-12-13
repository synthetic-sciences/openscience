import { expect, test } from "bun:test"
import { settleRequests, settledCall, staleAnswer, withoutCall, withoutRequest } from "./permission-requests"

const request = (id: string, callID?: string) => ({
  id,
  sessionID: "ses_1",
  ...(callID ? { tool: { messageID: "msg_1", callID } } : {}),
})

test("a tool call that finished settles its call: no request it raised can still be live", () => {
  expect(settledCall({ type: "tool", callID: "c1", state: { status: "error" } })).toBe("c1")
  expect(settledCall({ type: "tool", callID: "c1", state: { status: "completed" } })).toBe("c1")
  expect(settledCall({ type: "tool", callID: "c1", state: { status: "running" } })).toBeUndefined()
  expect(settledCall({ type: "tool", callID: "c1", state: { status: "pending" } })).toBeUndefined()
  expect(settledCall({ type: "text" })).toBeUndefined()
})

test("the expired card of an earlier call goes, so the live request is the one shown (the first)", () => {
  const old = request("per_1", "c_old")
  const live = request("per_2", "c_new")
  expect(withoutCall([old, live], "c_old")).toEqual([live])
  // Nothing to drop: undefined, the store stays as it is.
  expect(withoutCall([old, live], "c_other")).toBeUndefined()
  expect(withoutCall(undefined, "c_old")).toBeUndefined()
  expect(withoutRequest([old, live], "per_1")).toEqual([live])
  expect(withoutRequest([old, live], "per_9")).toBeUndefined()
})

test("an answer the backend says found nothing waiting is stale; a true or a failed call is not", () => {
  expect(staleAnswer({ data: false })).toBe(true)
  expect(staleAnswer({ data: true })).toBe(false)
  expect(staleAnswer({ error: { message: "boom" } })).toBe(false)
  expect(staleAnswer(undefined)).toBe(false)
})

test("in the store: the old call's part fails (its card expired), the new request becomes the first, the one shown", () => {
  const { createStore } = require("solid-js/store") as typeof import("solid-js/store")
  const old = request("per_1", "c_old")
  const live = request("per_2", "c_new")
  const [store, setStore] = createStore<{
    permission: Record<string, ReturnType<typeof request>[]>
    question: Record<string, ReturnType<typeof request>[]>
  }>({ permission: { ses_1: [old, live] }, question: { ses_1: [request("que_1", "c_old")] } })
  const set = (key: "permission" | "question", sessionID: string, list: ReturnType<typeof request>[]) =>
    setStore(key, sessionID, list)
  settleRequests(store, set, { type: "tool", callID: "c_new", sessionID: "ses_1", state: { status: "running" } })
  expect(store.permission.ses_1?.[0]?.id).toBe("per_1")
  settleRequests(store, set, { type: "tool", callID: "c_old", sessionID: "ses_1", state: { status: "error" } })
  expect(store.permission.ses_1?.map((item) => item.id)).toEqual(["per_2"])
  expect(store.question.ses_1).toEqual([])
})

test("a request is matched to its call by message and call id: a call id reused in another message withdraws nothing", () => {
  const live = { id: "per_2", sessionID: "ses_1", tool: { messageID: "msg_2", callID: "c1" } }
  // An older message's part with the same call id (a provider reusing ids) finishes, or is rewritten.
  expect(withoutCall([live], "c1", "msg_1")).toBeUndefined()
  expect(withoutCall([live], "c1", "msg_2")).toEqual([])
  const { createStore } = require("solid-js/store") as typeof import("solid-js/store")
  const [store, setStore] = createStore<{ permission: Record<string, any[]>; question: Record<string, any[]> }>({
    permission: { ses_1: [live] },
    question: {},
  })
  settleRequests(store, (key, sessionID, list) => setStore(key, sessionID, list), {
    type: "tool",
    callID: "c1",
    messageID: "msg_1",
    sessionID: "ses_1",
    state: { status: "completed" },
  })
  expect(store.permission.ses_1).toEqual([live])
})
