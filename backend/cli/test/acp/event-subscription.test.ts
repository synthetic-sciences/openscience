import { describe, expect, test } from "bun:test"
import { ACP } from "../../src/acp/agent"
import type { AgentSideConnection } from "@agentclientprotocol/sdk"
import type { Event } from "@synsci/sdk/v2"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"

type SessionUpdateParams = Parameters<AgentSideConnection["sessionUpdate"]>[0]
type RequestPermissionParams = Parameters<AgentSideConnection["requestPermission"]>[0]
type RequestPermissionResult = Awaited<ReturnType<AgentSideConnection["requestPermission"]>>

type GlobalEventEnvelope = {
  directory?: string
  payload?: Event
}

type EventController = {
  push: (event: GlobalEventEnvelope) => void
  close: () => void
}

function createEventStream() {
  const queue: GlobalEventEnvelope[] = []
  const waiters: Array<(value: GlobalEventEnvelope | undefined) => void> = []
  const state = { closed: false }

  const push = (event: GlobalEventEnvelope) => {
    const waiter = waiters.shift()
    if (waiter) {
      waiter(event)
      return
    }
    queue.push(event)
  }

  const close = () => {
    state.closed = true
    for (const waiter of waiters.splice(0)) {
      waiter(undefined)
    }
  }

  const stream = async function* (signal?: AbortSignal) {
    while (true) {
      if (signal?.aborted) return
      const next = queue.shift()
      if (next) {
        yield next
        continue
      }
      if (state.closed) return
      const value = await new Promise<GlobalEventEnvelope | undefined>((resolve) => {
        waiters.push(resolve)
        if (!signal) return
        signal.addEventListener("abort", () => resolve(undefined), { once: true })
      })
      if (!value) return
      yield value
    }
  }

  return { controller: { push, close } satisfies EventController, stream }
}

function createFakeAgent() {
  const updates = new Map<string, string[]>()
  const chunks = new Map<string, string>()
  const previews: Array<{ sessionId: string; path: string; content: string }> = []
  const replies: Array<{ requestID: string; reply: string; directory: string }> = []
  const record = (sessionId: string, type: string) => {
    const list = updates.get(sessionId) ?? []
    list.push(type)
    updates.set(sessionId, list)
  }

  const connection = {
    async sessionUpdate(params: SessionUpdateParams) {
      const update = params.update
      const type = update?.sessionUpdate ?? "unknown"
      record(params.sessionId, type)
      if (update?.sessionUpdate === "agent_message_chunk") {
        const content = update.content
        if (content?.type !== "text") return
        if (typeof content.text !== "string") return
        chunks.set(params.sessionId, (chunks.get(params.sessionId) ?? "") + content.text)
      }
    },
    async requestPermission(_params: RequestPermissionParams): Promise<RequestPermissionResult> {
      return { outcome: { outcome: "selected", optionId: "once" } } as RequestPermissionResult
    },
    async writeTextFile(params: { sessionId: string; path: string; content: string }) {
      previews.push(params)
    },
  } as unknown as AgentSideConnection

  const { controller, stream } = createEventStream()
  const calls = {
    eventSubscribe: 0,
    sessionCreate: 0,
  }

  const sdk = {
    global: {
      event: async (opts?: { signal?: AbortSignal }) => {
        calls.eventSubscribe++
        return { stream: stream(opts?.signal) }
      },
    },
    session: {
      create: async (_params?: any) => {
        calls.sessionCreate++
        return {
          data: {
            id: `ses_${calls.sessionCreate}`,
            time: { created: new Date().toISOString() },
          },
        }
      },
      get: async (_params?: any) => {
        return {
          data: {
            id: "ses_1",
            time: { created: new Date().toISOString() },
          },
        }
      },
      messages: async () => {
        return { data: [] }
      },
      message: async () => {
        return {
          data: {
            info: {
              role: "assistant",
            },
          },
        }
      },
    },
    permission: {
      reply: async (params: { requestID: string; reply: string; directory: string }) => {
        replies.push(params)
        return { data: true }
      },
      respond: async () => {
        return { data: true }
      },
    },
    config: {
      providers: async () => {
        return {
          data: {
            providers: [
              {
                id: "openrouter",
                name: "OpenRouter",
                models: {
                  "openai/gpt-5-nano": { id: "openai/gpt-5-nano", name: "GPT-5 Nano" },
                },
              },
            ],
          },
        }
      },
    },
    app: {
      agents: async () => {
        return {
          data: [
            {
              name: "build",
              description: "build",
              mode: "agent",
            },
          ],
        }
      },
    },
    command: {
      list: async () => {
        return { data: [] }
      },
    },
    mcp: {
      add: async () => {
        return { data: true }
      },
    },
  } as any

  const agent = new ACP.Agent(connection, {
    sdk,
    defaultModel: { providerID: "openrouter", modelID: "openai/gpt-5-nano" },
  } as any)

  const stop = () => {
    controller.close()
    ;(agent as any).eventAbort.abort()
  }

  return { agent, controller, calls, updates, chunks, previews, replies, stop, sdk, connection }
}

async function waitFor(check: () => boolean, attempts = 100): Promise<void> {
  if (check()) return
  if (attempts <= 0) throw new Error("Timed out waiting for ACP event handling")
  await Bun.sleep(10)
  return waitFor(check, attempts - 1)
}

describe("acp.agent event subscription", () => {
  test("keeps ordinary edit previews but skips oversized files without withholding approval", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, controller, previews, replies, stop } = createFakeAgent()
        const sessionID = await agent.newSession({ cwd: tmp.path, mcpServers: [] } as any).then((x) => x.sessionId)
        const filepath = `${tmp.path}/paper.txt`
        const diff = "@@ -1,1 +1,1 @@\n-old\n+new\n"
        await Bun.write(filepath, "old\n")

        const permission = (id: string, metadata = { filepath, diff }) =>
          controller.push({
            directory: tmp.path,
            payload: {
              type: "permission.asked",
              properties: {
                id,
                sessionID,
                permission: "edit",
                metadata,
              },
            } as any,
          })

        permission("permission-small")
        await waitFor(() => replies.length === 1)
        expect(previews).toEqual([{ sessionId: sessionID, path: filepath, content: "new\n" }])
        expect(replies[0]).toMatchObject({ requestID: "permission-small", reply: "once" })

        await Bun.write(filepath, `old\n${"x".repeat(ACP.MAX_EDIT_PREVIEW_BYTES)}`)
        permission("permission-large")
        await waitFor(() => replies.length === 2)
        expect(previews).toHaveLength(1)
        expect(replies[1]).toMatchObject({ requestID: "permission-large", reply: "once" })

        await Bun.write(filepath, "old\n")
        permission("permission-large-diff", { filepath, diff: "x".repeat(ACP.MAX_EDIT_DIFF_BYTES + 1) })
        await waitFor(() => replies.length === 3)
        expect(previews).toHaveLength(1)
        expect(replies[2]).toMatchObject({ requestID: "permission-large-diff", reply: "once" })
        stop()
      },
    })
  })

  test("routes message.part.updated by the event sessionID (no cross-session pollution)", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, controller, updates, stop } = createFakeAgent()
        const cwd = "/tmp/openscience-acp-test"

        const sessionA = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)
        const sessionB = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)

        controller.push({
          directory: cwd,
          payload: {
            type: "message.part.updated",
            properties: {
              part: {
                sessionID: sessionB,
                messageID: "msg_1",
                type: "text",
                synthetic: false,
              },
              delta: "hello",
            },
          },
        } as any)

        await new Promise((r) => setTimeout(r, 10))

        expect((updates.get(sessionA) ?? []).includes("agent_message_chunk")).toBe(false)
        expect((updates.get(sessionB) ?? []).includes("agent_message_chunk")).toBe(true)

        stop()
      },
    })
  })

  test("keeps concurrent sessions isolated when message.part.updated events are interleaved", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, controller, chunks, stop } = createFakeAgent()
        const cwd = "/tmp/openscience-acp-test"

        const sessionA = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)
        const sessionB = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)

        const tokenA = ["ALPHA_", "111", "_X"]
        const tokenB = ["BETA_", "222", "_Y"]

        const push = (sessionId: string, messageID: string, delta: string) => {
          controller.push({
            directory: cwd,
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  sessionID: sessionId,
                  messageID,
                  type: "text",
                  synthetic: false,
                },
                delta,
              },
            },
          } as any)
        }

        push(sessionA, "msg_a", tokenA[0])
        push(sessionB, "msg_b", tokenB[0])
        push(sessionA, "msg_a", tokenA[1])
        push(sessionB, "msg_b", tokenB[1])
        push(sessionA, "msg_a", tokenA[2])
        push(sessionB, "msg_b", tokenB[2])

        await new Promise((r) => setTimeout(r, 20))

        const a = chunks.get(sessionA) ?? ""
        const b = chunks.get(sessionB) ?? ""

        expect(a).toContain(tokenA.join(""))
        expect(b).toContain(tokenB.join(""))
        for (const part of tokenB) expect(a).not.toContain(part)
        for (const part of tokenA) expect(b).not.toContain(part)

        stop()
      },
    })
  })

  test("does not create additional event subscriptions on repeated loadSession()", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, calls, stop } = createFakeAgent()
        const cwd = "/tmp/openscience-acp-test"

        const sessionId = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)

        await agent.loadSession({ sessionId, cwd, mcpServers: [] } as any)
        await agent.loadSession({ sessionId, cwd, mcpServers: [] } as any)
        await agent.loadSession({ sessionId, cwd, mcpServers: [] } as any)
        await agent.loadSession({ sessionId, cwd, mcpServers: [] } as any)

        expect(calls.eventSubscribe).toBe(1)

        stop()
      },
    })
  })

  test("completes a todowrite tool call whose output is not valid JSON", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, controller, updates, stop } = createFakeAgent()
        const cwd = "/tmp/openscience-acp-test"

        const sessionID = await agent.newSession({ cwd, mcpServers: [] }).then((x) => x.sessionId)

        controller.push({
          directory: cwd,
          payload: {
            type: "message.part.updated",
            properties: {
              part: {
                id: "prt_todo_invalid",
                sessionID,
                messageID: "msg_1",
                callID: "call_1",
                type: "tool",
                tool: "todowrite",
                state: {
                  status: "completed",
                  input: {},
                  output: "the model narrated instead of emitting json",
                  title: "todowrite",
                  metadata: {},
                  time: { start: 1, end: 2 },
                },
              },
            },
          },
        })

        await waitFor(() => (updates.get(sessionID) ?? []).includes("tool_call_update"))

        expect(updates.get(sessionID)).toContain("tool_call_update")
        expect(updates.get(sessionID)).not.toContain("plan")
        stop()
      },
    })
  })

  test("replays a session whose todowrite history is not valid JSON", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, updates, stop, sdk } = createFakeAgent()
        const cwd = "/tmp/openscience-acp-test"

        const sessionID = await agent.newSession({ cwd, mcpServers: [] }).then((x) => x.sessionId)

        sdk.session.messages = async () => ({
          data: [
            {
              info: { role: "assistant", sessionID },
              parts: [
                {
                  type: "tool",
                  callID: "call_replay",
                  tool: "todowrite",
                  state: {
                    status: "completed",
                    input: {},
                    output: "not json",
                    title: "todowrite",
                    metadata: {},
                  },
                },
              ],
            },
          ],
        })

        await agent.loadSession({ sessionId: sessionID, cwd, mcpServers: [] })

        expect(updates.get(sessionID)).toContain("tool_call_update")
        stop()
      },
    })
  })

  test("handles a rejected edit preview write instead of leaving it unhandled", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => {
          unhandled.push(reason)
        }
        process.on("unhandledRejection", onUnhandled)
        try {
          const { agent, controller, connection, replies, stop } = createFakeAgent()
          connection.writeTextFile = async () => {
            throw new Error("path is outside the client roots")
          }

          const sessionID = await agent.newSession({ cwd: tmp.path, mcpServers: [] }).then((x) => x.sessionId)
          const filepath = `${tmp.path}/paper.txt`
          await Bun.write(filepath, "old\n")

          controller.push({
            directory: tmp.path,
            payload: {
              type: "permission.asked",
              properties: {
                id: "permission-rejected-preview",
                sessionID,
                permission: "edit",
                patterns: [filepath],
                always: [filepath],
                metadata: { filepath, diff: "@@ -1,1 +1,1 @@\n-old\n+new\n" },
              },
            },
          })

          await waitFor(() => replies.length === 1)
          await Bun.sleep(50)

          expect(unhandled).toEqual([])
          expect(replies[0]).toMatchObject({ requestID: "permission-rejected-preview", reply: "once" })
          stop()
        } finally {
          process.off("unhandledRejection", onUnhandled)
        }
      },
    })
  })

  test("pages sessions without dropping those sharing a boundary millisecond", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, stop, sdk } = createFakeAgent()
        const session = (id: string, updated: number) => ({
          id,
          directory: tmp.path,
          title: id,
          time: { updated },
        })

        sdk.session.list = async () => ({
          data: [
            ...Array.from({ length: 99 }, (_, i) => session(`ses_top_${i}`, 200 - i)),
            session("ses_boundary_Z", 101),
            session("ses_boundary_a", 101),
            session("ses_tail_1", 100),
            session("ses_tail_2", 99),
            session("ses_tail_3", 98),
          ],
        })

        const first = await agent.listSessions({ cwd: tmp.path })
        const second = await agent.listSessions({ cwd: tmp.path, cursor: first.nextCursor })

        const ids = [...first.sessions, ...second.sessions].map((entry) => entry.sessionId)
        expect(new Set(ids).size).toBe(ids.length)
        expect(ids).toContain("ses_boundary_a")
        const legacy = await agent.listSessions({ cwd: tmp.path, cursor: "101" })
        expect(legacy.sessions.map((entry) => entry.sessionId)).toEqual(["ses_tail_1", "ses_tail_2", "ses_tail_3"])
        expect(ids).toHaveLength(104)
        stop()
      },
    })
  })

  test("browser confirmations and web egress offer only allow once and reject; Always on a site approves the exact origin", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const { agent, controller, replies, stop, connection } = createFakeAgent()
        const offered: Record<string, string[]> = {}
        connection.requestPermission = async (params: RequestPermissionParams) => {
          offered[params.toolCall.toolCallId] = params.options.map((option) => option.optionId)
          const last = params.options.findLast((option) => option.optionId !== "reject")
          return { outcome: { outcome: "selected", optionId: last!.optionId } } as RequestPermissionResult
        }
        const sessionID = await agent.newSession({ cwd: tmp.path, mcpServers: [] } as any).then((x) => x.sessionId)
        const push = (id: string, permission: string, metadata: Record<string, unknown>, always: string[]) =>
          controller.push({
            directory: tmp.path,
            payload: {
              type: "permission.asked",
              properties: { id, sessionID, permission, patterns: [], metadata, always },
            } as any,
          })

        push("perm_confirm", "browser_confirm", { confirm: { kind: "submit", host: "login.uni.edu" } }, [])
        await waitFor(() => replies.length === 1)
        expect(offered.perm_confirm).toEqual(["once", "reject"])
        expect(replies[0]).toMatchObject({ requestID: "perm_confirm", reply: "once" })

        push(
          "perm_egress",
          "web_egress",
          { url: "https://data.example/x", network: { host: "data.example" }, egress: true },
          ["data.example"],
        )
        await waitFor(() => replies.length === 2)
        expect(offered.perm_egress).toEqual(["once", "reject"])
        expect(replies[1]).toMatchObject({ requestID: "perm_egress", reply: "once" })

        const origin = "https://www-x.ezproxy.uni.edu"
        push(
          "perm_site",
          "browser_site",
          {
            browser: {
              url: `${origin}/a`,
              origin,
              host: "www-x.ezproxy.uni.edu",
              turn: "msg_1",
              subdomains: "ezproxy.uni.edu",
            },
          },
          [origin, "*.ezproxy.uni.edu"],
        )
        await waitFor(() => replies.length === 3)
        expect(offered.perm_site).toEqual(["once", "always", "reject"])
        expect(replies[2]).toMatchObject({ requestID: "perm_site", reply: "always", patterns: [origin] })
        stop()
      },
    })
  })

  test("permission.asked events are handled and replied", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const permissionReplies: string[] = []
        const { agent, controller, stop, sdk } = createFakeAgent()
        sdk.permission.reply = async (params: any) => {
          permissionReplies.push(params.requestID)
          return { data: true }
        }
        const cwd = "/tmp/openscience-acp-test"

        const sessionA = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)

        controller.push({
          directory: cwd,
          payload: {
            type: "permission.asked",
            properties: {
              id: "perm_1",
              sessionID: sessionA,
              permission: "bash",
              patterns: ["*"],
              metadata: {},
              always: [],
            },
          },
        } as any)

        await new Promise((r) => setTimeout(r, 20))

        expect(permissionReplies).toContain("perm_1")

        stop()
      },
    })
  })

  test("permission prompt on session A does not block message updates for session B", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const permissionReplies: string[] = []
        let resolvePermissionA: (() => void) | undefined
        const permissionABlocking = new Promise<void>((r) => {
          resolvePermissionA = r
        })

        const { agent, controller, chunks, stop, sdk, connection } = createFakeAgent()

        // Make permission request for session A block until we release it
        const originalRequestPermission = connection.requestPermission.bind(connection)
        let permissionCalls = 0
        connection.requestPermission = async (params: RequestPermissionParams) => {
          permissionCalls++
          if (params.sessionId.endsWith("1")) {
            await permissionABlocking
          }
          return originalRequestPermission(params)
        }

        sdk.permission.reply = async (params: any) => {
          permissionReplies.push(params.requestID)
          return { data: true }
        }

        const cwd = "/tmp/openscience-acp-test"

        const sessionA = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)
        const sessionB = await agent.newSession({ cwd, mcpServers: [] } as any).then((x) => x.sessionId)

        // Push permission.asked for session A (will block)
        controller.push({
          directory: cwd,
          payload: {
            type: "permission.asked",
            properties: {
              id: "perm_a",
              sessionID: sessionA,
              permission: "bash",
              patterns: ["*"],
              metadata: {},
              always: [],
            },
          },
        } as any)

        // Give time for permission handling to start
        await new Promise((r) => setTimeout(r, 10))

        // Push message for session B while A's permission is pending
        controller.push({
          directory: cwd,
          payload: {
            type: "message.part.updated",
            properties: {
              part: {
                sessionID: sessionB,
                messageID: "msg_b",
                type: "text",
                synthetic: false,
              },
              delta: "session_b_message",
            },
          },
        } as any)

        // Wait for session B's message to be processed
        await new Promise((r) => setTimeout(r, 20))

        // Session B should have received message even though A's permission is still pending
        expect(chunks.get(sessionB) ?? "").toContain("session_b_message")
        expect(permissionReplies).not.toContain("perm_a")

        // Release session A's permission
        resolvePermissionA!()
        await new Promise((r) => setTimeout(r, 20))

        // Now session A's permission should be replied
        expect(permissionReplies).toContain("perm_a")

        stop()
      },
    })
  })
})
