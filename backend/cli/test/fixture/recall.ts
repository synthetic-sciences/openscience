import { Identifier } from "../../src/id/id"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import type { MessageV2 } from "../../src/session/message-v2"
import { Storage } from "../../src/storage/storage"

export function context(sessionID: string) {
  return {
    sessionID,
    messageID: "msg_now",
    agent: "research",
    abort: new AbortController().signal,
    messages: [] as MessageV2.WithParts[],
    metadata: () => {},
    ask: async () => {},
  }
}

/** One completed user/assistant turn, or an unfinished one through `options`. */
export async function exchange(
  sessionID: string,
  user: string,
  answer: string,
  options: Partial<MessageV2.Assistant> = {},
) {
  const prompt: MessageV2.User = {
    id: Identifier.ascending("message"),
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "research",
    model: { providerID: "test", modelID: "test" },
    effort: "normal",
  }
  await Session.updateMessage(prompt)
  await Session.updatePart({
    id: Identifier.ascending("part"),
    sessionID,
    messageID: prompt.id,
    type: "text",
    text: user,
  })
  const assistant = await Session.updateMessage({
    id: Identifier.ascending("message"),
    sessionID,
    role: "assistant",
    parentID: prompt.id,
    time: { created: Date.now(), completed: Date.now() },
    mode: "research",
    agent: "research",
    modelID: "test",
    providerID: "test",
    path: { cwd: Instance.directory, root: Instance.worktree },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: "stop",
    ...options,
  })
  await Session.updatePart({
    id: Identifier.ascending("part"),
    sessionID,
    messageID: assistant.id,
    type: "text",
    text: answer,
  })
  return { prompt, assistant }
}

/** Store a session as another folder of the same project would have. */
export async function move(session: Session.Info, directory: string, updated = session.time.updated) {
  const moved = { ...session, directory, time: { ...session.time, updated } }
  await Storage.write(["session", Instance.project.id, session.id], moved)
  return moved
}
