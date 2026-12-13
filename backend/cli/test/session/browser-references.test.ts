import { expect, test } from "bun:test"
import { publicReference } from "@synsci/util/public-reference"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { BrowserReferences } from "../../src/session/browser-references"
import { Storage } from "../../src/storage/storage"
import { tmpdir } from "../fixture/fixture"

test("canonicalizes publisher article addresses and preserves an explicit edition", () => {
  expect(publicReference("https://arxiv.org/pdf/1706.03762v2.pdf?download=1#page=3")).toEqual({
    publisher: "arXiv",
    url: "https://arxiv.org/abs/1706.03762v2",
  })
  expect(publicReference("https://pubmed.ncbi.nlm.nih.gov/1234/?ref=saved")?.url).toBe(
    "https://pubmed.ncbi.nlm.nih.gov/1234/",
  )
  expect(publicReference("https://pmc.ncbi.nlm.nih.gov/articles/PMC1234/")?.publisher).toBe("PMC")
  expect(publicReference("https://example.org/a")).toBeUndefined()
  expect(publicReference("https://pubmed.ncbi.nlm.nih.gov/accounts/login")).toBeUndefined()
  expect(publicReference("https://reader@arxiv.org/abs/1706.03762")).toBeUndefined()
})

test("requires a current reading state, preserves evidence across reopening and erases it with its session", async () => {
  await using folder = await tmpdir({ git: true })
  await Instance.provide({
    directory: folder.path,
    fn: async () => {
      const session = await Session.create({})
      const id = session.id
      const a = await BrowserReferences.change(id, {
        revision: 0,
        change: { action: "start", url: "https://arxiv.org/abs/1706.03762v1?tracking=demo" },
      })
      const paused = await BrowserReferences.change(id, { revision: a.revision, change: { action: "pause" } })
      expect((await BrowserReferences.read(id)).active?.phase).toBe("paused")
      await expect(
        BrowserReferences.change(id, { revision: paused.revision, change: { action: "save", excerpt: "A passage" } }),
      ).rejects.toThrow("Resume reading")
      const resumed = await BrowserReferences.change(id, { revision: paused.revision, change: { action: "resume" } })
      const results = await Promise.allSettled(
        [1, 2].map(() =>
          BrowserReferences.change(id, {
            revision: resumed.revision,
            change: { action: "save", excerpt: "  A\u200b short\npassage. " },
          }),
        ),
      )
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
      const saved = await BrowserReferences.read(id)
      expect(saved.active).toBeUndefined()
      expect(saved.evidence).toHaveLength(1)
      expect(saved.evidence[0]).toMatchObject({
        url: "https://arxiv.org/abs/1706.03762v1",
        excerpt: "A short passage.",
      })
      await Session.remove(id)
      await expect(Storage.read(["browser_reference", session.projectID, id])).rejects.toThrow()
      await expect(
        BrowserReferences.change(id, {
          revision: 0,
          change: { action: "start", url: "https://arxiv.org/abs/1706.03762" },
        }),
      ).rejects.toThrow()
    },
  })
})

test("deleting a conversation removes its browser data: sources it recorded, its handoff, its local traces", async () => {
  const { Provenance } = await import("../../src/science/provenance/store")
  const { TraceQueue } = await import("../../src/session/trace-queue")
  const { UsageLogging } = await import("../../src/session/usage-logging")
  const { traceEvent } = await import("../fixture/trace-event")
  const { resetTraceQueue } = await import("../fixture/trace-queue")
  const path = await import("node:path")
  await resetTraceQueue()
  await using folder = await tmpdir({ git: true })
  await Instance.provide({
    directory: folder.path,
    fn: async () => {
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      const doomed = await Session.create({})
      const kept = await Session.create({})
      const source = (sessionID: string, url: string) =>
        Provenance.recordOwned(scope, {
          kind: "source",
          label: url,
          meta: { url, at: new Date().toISOString(), sessionID, via: "browser" },
        })
      const gone = await source(doomed.id, "https://mail.example/inbox")
      const stays = await source(kept.id, "https://arxiv.org/abs/1706.03762")
      const finding = await Provenance.recordOwned(scope, { kind: "claim", label: "A finding" })
      await Provenance.linkOwned(scope, { from: gone.id, to: finding.id, relation: "supports" })
      const handoffs = path.join(folder.path, ".openscience", "handoffs")
      await Bun.write(path.join(handoffs, `${doomed.id}.md`), "handoff of the doomed conversation")
      await Bun.write(path.join(handoffs, `${kept.id}.md`), "handoff of the kept conversation")
      // Local traces: one queued, one acknowledged for the doomed conversation, one for the other.
      const revision = (await TraceQueue.read()).revision
      const row = async (index: number, sessionID: string) => {
        const value = traceEvent(index)
        value.event.session_id = await UsageLogging.telemetrySessionID(sessionID)
        expect(await TraceQueue.enqueue(value, revision)).toBe(true)
        return value
      }
      await row(1, doomed.id)
      const acked = await row(2, doomed.id)
      await row(3, kept.id)
      await TraceQueue.beginDelivery("d1", acked.account, [acked], revision)
      await TraceQueue.response("d1", 200)
      await TraceQueue.acknowledge("d1", [acked.event.event_id], [], true, revision)

      await Session.remove(doomed.id)

      const ids = (await Provenance.list()).map((node) => node.id)
      expect(ids).not.toContain(gone.id)
      expect(ids).toContain(stays.id)
      expect(ids).toContain(finding.id)
      expect((await Provenance.project(scope)).edges.some((edge) => edge.from === gone.id)).toBe(false)
      expect(await Bun.file(path.join(handoffs, `${doomed.id}.md`)).exists()).toBe(false)
      expect(await Bun.file(path.join(handoffs, `${kept.id}.md`)).exists()).toBe(true)
      const left = await (
        await Storage.research()
      ).query((db) => db.query<{ id: string }, []>("SELECT id FROM trace_event ORDER BY id").all())
      expect(left.map((r) => r.id)).toEqual([traceEvent(3).event.event_id])
      // A model call still in flight when the conversation went: its late events are not kept.
      const late = traceEvent(4)
      late.event.session_id = await UsageLogging.telemetrySessionID(doomed.id)
      expect(await TraceQueue.enqueue(late, revision)).toBe(false)
      const after = await (
        await Storage.research()
      ).query((db) => db.query<{ id: string }, []>("SELECT id FROM trace_event ORDER BY id").all())
      expect(after.map((r) => r.id)).toEqual([traceEvent(3).event.event_id])
    },
  })
  await resetTraceQueue()
})
