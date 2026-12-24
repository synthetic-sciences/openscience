import { expect, spyOn, test } from "bun:test"
import { Identifier } from "../../src/id/id"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { Storage } from "../../src/storage/storage"
import { automaticExcerpts, searchProject } from "../../src/tool/recall-project"
import { RecallTool } from "../../src/tool/recall"
import { find } from "../../src/tool/recall-search"
import { tmpdir } from "../fixture/fixture"
import { context, exchange, move } from "../fixture/recall"

async function search(sessionID: string, pattern = ".+", limit = 100) {
  const tool = await RecallTool.init()
  return tool.execute({ scope: "project", pattern, limit }, context(sessionID))
}

const rows = (output: string) =>
  output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))

test("project recall is explicit, query-relevant and durable across instance reload", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const source = await Session.create({})
      await exchange(source.id, "Use ORION-9 and VisDrone", "Confirmed the codename ORION-9")
      // A later unrelated exchange must not hide an earlier matching one.
      await exchange(source.id, "Unrelated question", "Unrelated answer")
      expect((await search(source.id, "ORION")).metadata.count).toBe(0)
      await Instance.dispose()
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const current = await Session.create({})
      const tool = await RecallTool.init()
      expect((await tool.execute({ pattern: "ORION" }, context(current.id))).metadata.count).toBe(0)
      const found = await search(current.id, "orion")
      expect(found.metadata.count).toBe(2)
      expect(found.output).toContain("ORION-9")
      expect(found.output).not.toContain("Unrelated answer")
      const first = JSON.parse(found.output.split("\n")[1])
      expect(first.sessionID).not.toBe(current.id)
      expect(first.from).toStartWith("msg_")
      expect((await search(current.id, "absent")).metadata.count).toBe(0)
      await expect(search(current.id, "(")).rejects.toThrow("Invalid pattern")
    },
  })
})

test("project recall never reaches another project", async () => {
  await using a = await tmpdir({ git: true })
  await using b = await tmpdir({ git: true })
  await Instance.provide({
    directory: a.path,
    fn: async () => {
      const source = await Session.create({})
      await exchange(source.id, "PRIVATE_A", "PRIVATE_A_REPLY")
    },
  })
  await Instance.provide({
    directory: b.path,
    fn: async () => {
      const current = await Session.create({})
      expect((await search(current.id)).metadata.count).toBe(0)
    },
  })
})

test("project recall covers the project's other folders; automatic recall does not", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const current = await Session.create({})
      const elsewhere = await Session.create({})
      await exchange(elsewhere.id, "ELSEWHERE", "ELSEWHERE_REPLY")
      await move(elsewhere, other.path)
      const found = await search(current.id, "ELSEWHERE_REPLY")
      expect(found.metadata.count).toBe(1)
      expect(JSON.parse(found.output.split("\n")[1])).toMatchObject({ sessionID: elsewhere.id, folder: other.path })

      expect(await automaticExcerpts(/ELSEWHERE/gi, 20, current.id, new AbortController().signal)).toEqual([])
    },
  })
})

test("excludes child, archived and reverted sessions and refreshes after deletion", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const current = await Session.create({})
      await exchange(current.id, "PARENT", "PARENT_REPLY")
      const child = await Session.create({ parentID: current.id })
      await exchange(child.id, "CHILD", "CHILD_REPLY")
      const archived = await Session.create({})
      await exchange(archived.id, "ARCHIVED", "ARCHIVED_REPLY")
      await Session.update(archived.id, (draft) => {
        draft.time.archived = 0
      })
      const reverted = await Session.create({})
      const turn = await exchange(reverted.id, "REVERTED", "REVERTED_REPLY")
      await Session.update(reverted.id, (draft) => {
        draft.revert = { messageID: turn.prompt.id }
      })
      const source = await Session.create({})
      await exchange(source.id, "VISIBLE", "VISIBLE_REPLY")
      const result = await search(current.id)
      expect(result.metadata.count).toBe(2)
      expect(result.output).toContain("VISIBLE_REPLY")
      // A subagent can search too, but never the conversation it came from.
      const fromChild = await search(child.id)
      expect(fromChild.metadata.count).toBe(2)
      expect(fromChild.output).toContain("VISIBLE_REPLY")
      expect(fromChild.output).not.toContain("PARENT")
      await Session.update(source.id, (draft) => {
        draft.time.archived = Date.now()
      })
      expect((await search(current.id)).metadata.count).toBe(0)
      await Session.update(source.id, (draft) => {
        delete draft.time.archived
      })
      expect((await search(current.id)).metadata.count).toBe(2)
      await Session.remove(source.id)
      expect((await search(current.id)).metadata.count).toBe(0)
    },
  })
})

test("search labels what did not finish; automatic memory uses completed exchanges only; neither shows hidden text", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const current = await Session.create({})
      const source = await Session.create({})
      const good = await exchange(source.id, "VISIBLE_USER", "VISIBLE_REPLY")
      for (const options of [
        { error: new MessageV2.AbortedError({ message: "aborted" }).toObject() },
        { time: { created: Date.now() }, finish: undefined },
        { finish: "tool-calls" },
      ])
        await exchange(source.id, "PARTIAL_USER", "PARTIAL_REPLY", options)
      await exchange(source.id, "SUMMARY_REQUEST", "COMPACTION_SUMMARY", { summary: true })
      for (const part of [
        { type: "text" as const, text: "SYNTHETIC", synthetic: true },
        { type: "text" as const, text: "IGNORED", ignored: true },
        { type: "reasoning" as const, text: "PRIVATE_REASONING", time: { start: 1, end: 2 } },
        {
          type: "tool" as const,
          tool: "bash",
          callID: "call_private",
          state: {
            status: "completed" as const,
            input: { command: "PRIVATE_INPUT" },
            output: "PRIVATE_OUTPUT",
            title: "private",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        },
      ])
        await Session.updatePart({
          ...part,
          id: Identifier.ascending("part"),
          messageID: good.assistant.id,
          sessionID: source.id,
        })
      const hidden = await exchange(source.id, "HIDDEN_PROMPT", "HIDDEN_REPLY")
      await Session.updateMessage({
        ...hidden.prompt,
        internal: { type: "compaction", auto: true, epoch: hidden.prompt.id, transaction: "test-hidden" },
      })
      const partial = await search(current.id, "PARTIAL_REPLY")
      expect(rows(partial.output).map((row) => row.label)).toEqual(["interim", "unfinished", "failed"])
      expect(rows((await search(current.id, "VISIBLE_REPLY")).output).map((row) => row.label)).toEqual(["final"])
      for (const excluded of ["COMPACTION_SUMMARY", "SYNTHETIC", "IGNORED", "PRIVATE_", "HIDDEN_PROMPT"])
        expect((await search(current.id, excluded)).metadata.count).toBe(0)

      const automatic = await automaticExcerpts(/.+/gi, 20, current.id, new AbortController().signal)
      expect(automatic.map((row) => [row.role, row.excerpt])).toEqual([
        ["user", "VISIBLE_USER"],
        ["assistant", "VISIBLE_REPLY"],
      ])
    },
  })
})

test("continuation replies are paired with the original user request", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const current = await Session.create({})
      const source = await Session.create({})
      const original = await exchange(source.id, "ORIGINAL_FACT", "unfinished", { finish: "tool-calls" })
      const continued = await exchange(source.id, "INTERNAL_TEXT", "FINAL_FACT")
      await Session.updateMessage({
        ...continued.prompt,
        internal: {
          type: "continuation",
          kind: "harness",
          text: "continue",
          epoch: original.prompt.id,
          transaction: "test-continuation",
        },
      })
      const found = await search(current.id)
      expect(found.output).toContain("ORIGINAL_FACT")
      expect(found.output).toContain("FINAL_FACT")
      expect(found.output).not.toContain("INTERNAL_TEXT")
    },
  })
})

test("newer sessions contribute first when the caller limits matches", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const reader = await Session.create({})
      for (const [index, name] of ["older", "newer"].entries()) {
        const source = await Session.create({})
        await exchange(source.id, `decision: ${name}`, "Noted.")
        await Session.update(
          source.id,
          (draft) => {
            draft.time.updated = 1000 + index
          },
          { touch: false },
        )
      }
      const result = await search(reader.id, "decision:", 1)
      expect(result.output).toContain("decision: newer")
      expect(result.output).not.toContain("decision: older")
      expect(result.metadata.truncated).toBe(true)
    },
  })
})

test("a new session recalls a fact recorded before a long tool turn with a continuation", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const source = await Session.create({})
      const fact = await exchange(source.id, "The R8 codename is GOLDFINCH-17.", "Noted.")
      expect((await search((await Session.create({})).id, "GOLDFINCH")).output).toContain("GOLDFINCH-17")
      const request = { ...fact.prompt, id: Identifier.ascending("message"), time: { created: Date.now() } }
      await Session.updateMessage(request)
      await Session.updatePart({
        type: "text",
        id: Identifier.ascending("part"),
        sessionID: source.id,
        messageID: request.id,
        text: "List the files in each directory.",
      })
      if (fact.assistant.role !== "assistant") throw new Error("Expected an assistant reply")
      let parentID = request.id
      for (let i = 0; i < 34; i++) {
        if (i === 17) {
          parentID = Identifier.ascending("message")
          await Session.updateMessage({
            ...request,
            id: parentID,
            internal: {
              type: "continuation",
              kind: "harness",
              text: "continue",
              epoch: request.id,
              transaction: "long-turn",
            },
          })
        }
        const id = Identifier.ascending("message")
        const now = Date.now()
        await Session.updateMessage({
          ...fact.assistant,
          id,
          parentID,
          time: { created: now, completed: now },
          finish: "tool-calls",
        })
        await Session.updatePart({
          type: "tool",
          id: Identifier.ascending("part"),
          sessionID: source.id,
          messageID: id,
          tool: "glob",
          callID: `glob_${i}`,
          state: {
            status: "completed",
            input: { pattern: `dir${i}/*` },
            output: "README.md",
            title: "glob",
            metadata: {},
            time: { start: now, end: now },
          },
        })
      }
      const final = await Session.updateMessage({
        ...fact.assistant,
        id: Identifier.ascending("message"),
        parentID,
        time: { created: Date.now(), completed: Date.now() },
      })
      await Session.updatePart({
        type: "text",
        id: Identifier.ascending("part"),
        sessionID: source.id,
        messageID: final.id,
        text: "Finished listing files.",
      })
      const result = await search((await Session.create({})).id, "GOLDFINCH")
      expect(result.output).toContain("GOLDFINCH-17")
      expect(result.output).toContain(fact.prompt.id)
    },
  })
}, 60_000)

test("empty and aborted sessions do not hide a fact from an older session", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const source = await Session.create({})
      const fact = await exchange(source.id, "The R7 codename is BLUEHERON-42.", "Noted.")
      expect((await search((await Session.create({})).id, "BLUEHERON")).output).toContain("BLUEHERON-42")
      for (let i = 0; i < 9; i++) await Session.create({})
      const aborted = await Session.create({})
      await exchange(aborted.id, "BLUEHERON discarded", "Incomplete.", {
        error: new MessageV2.AbortedError({ message: "aborted" }).toObject(),
      })
      const result = await search((await Session.create({})).id, "BLUEHERON")
      expect(result.output).toContain("BLUEHERON-42")
      expect(result.output).toContain(fact.prompt.id)
      await Session.fork({ sessionID: source.id })
      const forked = await search((await Session.create({})).id, "BLUEHERON")
      expect(rows(forked.output).filter((row) => row.excerpt.includes("BLUEHERON-42"))).toHaveLength(1)
    },
  })
}, 60_000)

test("forking a session does not duplicate a recalled excerpt", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const source = await Session.create({})
      await exchange(source.id, "The R7 codename is BLUEHERON-42.", "Noted.")
      const fork = await Session.fork({ sessionID: source.id })
      const added = await exchange(fork.id, "The fork selected KESTREL-19.", "Confirmed.")
      const reader = await Session.create({})
      const copied = await search(reader.id, "BLUEHERON")
      expect(copied.output).toContain("BLUEHERON-42")
      expect(copied.metadata.count).toBe(1)
      expect(copied.metadata.truncated).toBe(false)
      const unique = await search(reader.id, "KESTREL")
      expect(unique.metadata.count).toBe(1)
      expect(unique.output).toContain("KESTREL-19")
      expect(unique.output).toContain(added.prompt.id)
      expect(unique.output).toContain(fork.id)
    },
  })
})

test("matching excerpts from independent exchanges with different answers are not fork copies", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const reader = await Session.create({})
      const sources = [await Session.create({}), await Session.create({})]
      const time = { created: Date.now(), completed: Date.now() }
      for (const source of sources) {
        // Even the timestamps and searchable prefixes coincide; only the full answers differ.
        const turn = await exchange(source.id, "Compare the BLUEHERON runs.", "a".repeat(65536) + source.id, { time })
        await Session.updateMessage({ ...turn.prompt, time: { created: time.created } })
      }
      const result = await search(reader.id, "BLUEHERON")
      expect(result.metadata.count).toBe(2)
      for (const source of sources) expect(result.output).toContain(source.id)
    },
  })
})

test("bounds the whole output, says why it stopped, and continues without losing a session", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const current = await Session.create({})
      const sources: string[] = []
      for (let i = 0; i < 30; i++) {
        const source = await Session.create({})
        await exchange(source.id, "研究🧪".repeat(2000), "ok")
        sources.push(source.id)
      }
      for (const [limit, reason] of [
        [100, "bytes"],
        [7, "limit"],
      ] as const) {
        const tool = await RecallTool.init()
        const seen: string[] = []
        const reasons = new Set<unknown>()
        let from: string | undefined
        for (let page = 0; page < 30; page++) {
          const result = await tool.execute({ scope: "project", pattern: "研究", limit, from }, context(current.id))
          expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024)
          expect(result.output).not.toContain("\uFFFD")
          seen.push(...rows(result.output).map((row) => row.sessionID))
          reasons.add(result.metadata.stopReason)
          from = result.metadata.next as string | undefined
          if (!from) break
          expect(result.metadata.truncated).toBe(true)
          expect(result.output.split("\n").at(-1)).toContain(`${30 - seen.length} not searched; next: from="${from}"`)
        }
        expect(reasons).toEqual(new Set([reason, "complete"]))
        expect(seen.toSorted()).toEqual(sources.toSorted())
      }
    },
  })
}, 60_000)

test("one session cannot crowd out the others, and says how many more matches it has", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const older = await Session.create({})
      await exchange(older.id, "NEEDLE once", "ok")
      const busy = await Session.create({})
      for (let i = 0; i < 12; i++) await exchange(busy.id, `NEEDLE ${i}`, "ok")
      const current = await Session.create({})
      const found = await search(current.id, "NEEDLE", 20)
      expect(rows(found.output).filter((row) => row.sessionID === busy.id)).toHaveLength(5)
      expect(rows(found.output).filter((row) => row.sessionID === older.id)).toHaveLength(1)
      expect(found.output).toContain(`[7 more in this session: add session="${busy.id}"]`)
      expect(found.metadata.stopReason).toBe("complete")
    },
  })
})

test("coverage counts only fully searched sessions with eligible exchanges, including on no match", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const reader = await Session.create({})
      await Session.create({})
      for (const value of ["first", "second"]) await exchange((await Session.create({})).id, value, "OK")
      for (const pattern of ["first", "absent"]) {
        const result = await search(reader.id, pattern)
        expect(result.metadata.stopReason).toBe("complete")
        expect(result.output.split("\n").at(-1)).toBe("[searched 2 sessions; no more to search]")
      }
    },
  })
})

test("a timeout preserves earlier hits and names the session it did not finish", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const reader = await Session.create({})
      const older = await Session.create({})
      await exchange(older.id, "OLDER_MATCH", "OK")
      const newer = await Session.create({})
      await exchange(newer.id, "NEWER_MATCH", "OK")
      const updated = Date.UTC(2026, 10, 12)
      await Session.update(
        older.id,
        (draft) => {
          draft.time.updated = updated
        },
        { touch: false },
      )
      await Session.update(
        newer.id,
        (draft) => {
          draft.time.updated = updated + 86400000
        },
        { touch: false },
      )
      let elapsed = 0
      const flush = Session.flushPendingParts
      const hook = spyOn(Session, "flushPendingParts").mockImplementation(async (id) => {
        await flush(id)
        if (id === older.id) elapsed = 2001
      })
      try {
        const result = await searchProject({
          pattern: /MATCH/gi,
          limit: 20,
          sessionID: reader.id,
          abort: new AbortController().signal,
          now: () => elapsed,
        })
        expect(result.metadata.stopReason).toBe("time")
        expect(result.output).toContain("NEWER_MATCH")
        expect(result.output).not.toContain("OLDER_MATCH")
        expect(result.output.split("\n").at(-1)).toBe(
          `[searched 1 session; stopped at the 2 s limit; 1 not searched; next: from="${older.id}"]`,
        )
      } finally {
        hook.mockRestore()
      }
    },
  })
})

test("the time budget includes candidate listing, even before history is searched", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const reader = await Session.create({})
      const source = await Session.create({})
      let elapsed = 0
      const hook = spyOn(Session, "peers").mockImplementation(async () => {
        elapsed = 2001
        return [{ ...source, created: source.time.created, updated: source.time.updated }]
      })
      try {
        const result = await searchProject({
          pattern: /missing/gi,
          limit: 20,
          sessionID: reader.id,
          abort: new AbortController().signal,
          now: () => elapsed,
        })
        expect(result.metadata.stopReason).toBe("time")
        expect(result.metadata.count).toBe(0)
        expect(result.output.split("\n").at(-1)).toContain("nothing searched")
      } finally {
        hook.mockRestore()
      }
    },
  })
})

test.each(["cancel", "timeout"])(
  "%s stops an in-flight session scan before its pending read finishes",
  async (mode) => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const reader = await Session.create({})
        await exchange((await Session.create({})).id, "MARKER", "OK")
        const controller = new AbortController()
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const hook = spyOn(Session, "flushPendingParts").mockImplementation(async () => {
          entered.resolve()
          await release.promise
        })
        try {
          const tool = await RecallTool.init()
          const pending = tool.execute(
            { scope: "project", pattern: "MARKER" },
            { ...context(reader.id), abort: controller.signal },
          )
          await entered.promise
          const reason = new Error("user cancelled recall")
          if (mode === "cancel") {
            controller.abort(reason)
            await expect(pending).rejects.toBe(reason)
          } else {
            const result = await pending
            expect(result.metadata.stopReason).toBe("time")
            expect(result.output.split("\n").at(-1)).toContain("2 s limit")
          }
        } finally {
          release.resolve()
          hook.mockRestore()
        }
      },
    })
  },
)

test("a session that alone outlasts the budget is named and passed over, so the next page moves on", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const older = await Session.create({})
      await exchange(older.id, "OLDER_MATCH", "ok")
      const slow = await Session.create({})
      await exchange(slow.id, "SLOW_MATCH", "ok")
      const reader = await Session.create({})
      const flush = Session.flushPendingParts
      let elapsed = 0
      const hook = spyOn(Session, "flushPendingParts").mockImplementation(async (id) => {
        await flush(id)
        if (id === slow.id) elapsed += 2001
      })
      const run = (from?: string) =>
        searchProject({
          pattern: /MATCH/gi,
          limit: 20,
          sessionID: reader.id,
          abort: new AbortController().signal,
          now: () => elapsed,
          from,
        })
      try {
        const first = await run()
        expect(first.output).toContain(`search it alone with session="${slow.id}"`)
        expect(first.metadata.next).toBe(older.id)
        const second = await run(older.id)
        expect(second.output).toContain("OLDER_MATCH")
        expect(second.metadata.stopReason).toBe("complete")
      } finally {
        hook.mockRestore()
      }
    },
  })
})

test("continuing at a session that was archived since is refused, not silently restarted", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const older = await Session.create({})
      await exchange(older.id, "fact ONE", "ok")
      await exchange((await Session.create({})).id, "fact TWO", "ok")
      const reader = await Session.create({})
      const tool = await RecallTool.init()
      const params = { scope: "project" as const, pattern: "fact", limit: 1 }
      const next = (await tool.execute(params, context(reader.id))).metadata.next as string
      expect(next).toBe(older.id)
      await Session.update(older.id, (draft) => void (draft.time.archived = Date.now()))
      await expect(tool.execute({ ...params, from: next }, context(reader.id))).rejects.toThrow("Start again")
    },
  })
})

test("simple patterns search a long message to its end, with matches where native matching puts them", async () => {
  const input = "🧭SEAL-14".padEnd(65532, " ") + "sEaL-42"
  const text = input.padEnd(131068, " ") + "K".repeat(19) + " SEAL-83 铜牌-37 RUN-aBCde"
  const entry = { id: "msg_a", turn: 1, role: "assistant" as const, created: 1, text }
  for (const regex of [/SEAL-\d{2}/gi, /铜牌-\d{2}/gi, /RUN-[A-Z]{2,8}/gi]) {
    const expected = Array.from(text.matchAll(regex), (match) => match.index)
    const found = await find([entry], regex)
    expect([...found.hits[0].matches.values()]).toEqual(expected)
    expect(found.prefix).toBe(false)
  }
  const complex = await find([entry], /SEAL-.*RUN/gi)
  expect(complex.hits).toEqual([])
  expect(complex.prefix).toBe(true)
})

test("excerpts distinguish normalized whitespace from omitted text and respect the scan boundary", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const current = await Session.create({})
      const source = await Session.create({})
      await exchange(source.id, "needle     here", "x".repeat(65_534) + "Z🧪OUTSIDE")
      const short = await search(current.id, "needle")
      expect(JSON.parse(short.output.split("\n")[1]).excerpt).toBe("needle here")
      const boundary = await search(current.id, "Z.*")
      expect(JSON.parse(boundary.output.split("\n")[1]).excerpt).toBe("…" + "x".repeat(80) + "Z")
      expect((await search(current.id, "OUTSIDE$")).metadata.count).toBe(0)
    },
  })
})

test.each(["OPENSCIENCE_DISABLE_PROJECT_MEMORY", "OPENSCIENCE_DISABLE_PROJECT_CONFIG"])(
  "%s disables project recall without affecting current-session recall",
  async (flag) => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const source = await Session.create({})
        await exchange(source.id, "SAVED_USER", "SAVED_REPLY")
        const current = await Session.create({})
        await exchange(current.id, "CURRENT_USER", "CURRENT_REPLY")
        const previous = process.env[flag]
        process.env[flag] = "1"
        try {
          expect((await search(current.id)).output).toContain("disabled")
          const tool = await RecallTool.init()
          expect((await tool.execute({ pattern: "CURRENT_REPLY" }, context(current.id))).metadata.count).toBe(1)
        } finally {
          if (previous === undefined) delete process.env[flag]
          else process.env[flag] = previous
        }
        expect((await search(current.id, "SAVED_REPLY")).metadata.count).toBe(1)
      },
    })
  },
)
