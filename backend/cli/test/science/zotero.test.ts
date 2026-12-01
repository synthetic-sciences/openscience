import { expect, test } from "bun:test"
import path from "node:path"
import { unlink, symlink } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { Zotero } from "../../src/research/zotero"
import { Papers } from "../../src/research/papers"
import { LiteratureTool } from "../../src/tool/literature"

const work = {
  id: "ref-1",
  type: "article-journal",
  title: "Measuring the length of a day",
  DOI: "https://doi.org/10.1000/SAMPLE",
  author: [{ given: "A.", family: "Researcher" }],
  abstract: "The archive reports one passage.",
  PDF: "file:///not-selected.pdf",
  note: "private metadata that should not be copied",
}
const other = { id: 2, type: "book", title: "Historical records", abstract: "Other record's private abstract." }
const ctx = {
  sessionID: "ses_zotero",
  messageID: "msg_zotero",
  callID: "call_zotero",
  agent: "research",
  abort: AbortSignal.any([]),
  messages: [],
  metadata() {},
  async ask() {},
}

test("only a selected export record becomes project evidence, preserving prior editions across refresh, source loss and removal", async () => {
  await using dir = await tmpdir({ git: true })
  const file = path.join(dir.path, "library.json")
  await Bun.write(file, JSON.stringify([work, other, { id: 1, title: "A task, not a bibliographic record." }]))
  await Instance.provide({
    directory: dir.path,
    fn: async () => {
      const view = await Zotero.preview("library.json")
      expect(view.skipped).toBe(1)
      expect(view.items.map((i) => i.key)).toEqual(["ref-1", "2"])
      expect(JSON.stringify(view)).not.toContain("private")
      const empty = await LiteratureTool.init()
      expect(empty.parameters.safeParse({ action: "selected" }).success).toBe(false)
      expect(empty.parameters.safeParse({ action: "search", query: "archive" }).success).toBe(true)
      expect(empty.description).not.toContain("Zotero")
      expect(await Papers.exports()).toEqual([])
      const [canonical] = await Papers.discover([{ title: work.title, doi: "10.1000/sample", sources: ["openalex"] }])
      const first = await Zotero.select(view.path, work.id, view.revision)
      expect(first).toMatchObject({ doi: "10.1000/sample", paper: canonical, state: "saved" })
      expect(first.recordHash).toHaveLength(64)
      expect(await Papers.citation(first.citation!)).toMatchObject({
        scope: "abstract",
        excerpt: work.abstract,
        status: "observed",
      })
      const tool = await LiteratureTool.init()
      expect(tool.parameters.safeParse({ action: "selected" }).success).toBe(true)
      expect(tool.description).toContain("Zotero")
      const listed = await tool.execute({ action: "selected" }, ctx)
      expect(listed.output).toContain(work.abstract)
      expect(listed.output).not.toContain(other.title)
      expect(listed.output).not.toContain("not-selected.pdf")
      expect(listed.output).not.toContain(work.note)
      const changed = "The revised export reports a different passage."
      await Bun.write(file, JSON.stringify([{ ...work, abstract: changed }, other]))
      await expect(Zotero.select(view.path, other.id.toString(), view.revision)).rejects.toThrow("changed")
      const next = await Zotero.refresh(first.selection)
      expect(next.citation).not.toBe(first.citation)
      expect(next.revision).not.toBe(first.revision)
      expect(next.recordHash).not.toBe(first.recordHash)
      expect(await Papers.citation(first.citation!)).toMatchObject({
        scope: "abstract",
        excerpt: work.abstract,
        status: "changed",
      })
      await unlink(file)
      expect(await Zotero.refresh(first.selection)).toMatchObject({ state: "unavailable" })
      expect(await Papers.citation(next.citation!)).toMatchObject({ excerpt: changed, status: "unavailable" })
      expect((await tool.execute({ action: "selected" }, ctx)).output).not.toContain(changed)
      expect(await Papers.removeExport(first.selection)).toBe(true)
      const revoked = await LiteratureTool.init()
      expect(revoked.parameters.safeParse({ action: "selected" }).success).toBe(false)
      expect(revoked.description).not.toContain("Zotero")
      expect(JSON.parse((await tool.execute({ action: "selected" }, ctx)).output)).toEqual([])
      expect(await Papers.exports()).toEqual([])
      await expect(Zotero.refresh(first.selection)).rejects.toThrow("removed")
      expect(await Papers.citation(first.citation!)).toMatchObject({ excerpt: work.abstract })
    },
  })
})

test("a DOI-free local record has a stable identity without conflating exports or exposing records from another project", async () => {
  await using left = await tmpdir({ git: true })
  await using right = await tmpdir({ git: true })
  const record = { ...other, author: [{ literal: "Archive committee" }] }
  const first = await Instance.provide({
    directory: left.path,
    fn: async () => {
      for (const path_ of ["a.json", "b.json"]) await Bun.write(path.join(left.path, path_), JSON.stringify([record]))
      const a = await Zotero.preview("a.json")
      const b = await Zotero.preview("b.json")
      const one = await Zotero.select(a.path, "2", a.revision)
      expect((await Zotero.select(b.path, "2", b.revision)).paper).not.toBe(one.paper)
      expect((await Zotero.refresh(one.selection)).paper).toBe(one.paper)
      await Bun.write(path.join(left.path, "a.json"), JSON.stringify([{ ...record, DOI: "10.1000/new-identifier" }]))
      expect(await Zotero.refresh(one.selection)).toMatchObject({ paper: one.paper, doi: "10.1000/new-identifier" })
      return one
    },
  })
  await Instance.provide({
    directory: right.path,
    fn: async () => {
      expect(await Papers.exportRecord(first.selection)).toBeUndefined()
      await expect(Zotero.refresh(first.selection)).rejects.toThrow("removed")
      expect(await Papers.citation(first.citation!)).toBeUndefined()
    },
  })
})

test("source selection rejects traversal, indirect files, duplicate IDs, oversized and malformed files", async () => {
  await using dir = await tmpdir({ git: true })
  await using elsewhere = await tmpdir()
  await Bun.write(path.join(elsewhere.path, "outside.json"), JSON.stringify([work]))
  await Instance.provide({
    directory: dir.path,
    fn: async () => {
      for (const input of [
        "../outside.json",
        path.join(elsewhere.path, "outside.json"),
        ".git/config.json",
        "C:\\private.json",
      ])
        await expect(Zotero.preview(input)).rejects.toThrow("inside this project")
      await symlink(path.join(elsewhere.path, "outside.json"), path.join(dir.path, "link.json"))
      await expect(Zotero.preview("link.json")).rejects.toThrow("unavailable")
      const file = path.join(dir.path, "invalid.json")
      await Bun.write(file, JSON.stringify([work, work]))
      await expect(Zotero.preview("invalid.json")).rejects.toThrow("duplicate")
      await Bun.write(file, "{ broken")
      await expect(Zotero.preview("invalid.json")).rejects.toThrow("CSL JSON array")
      await Bun.write(file, new Uint8Array(4 * 1024 * 1024 + 1))
      await expect(Zotero.preview("invalid.json")).rejects.toThrow("4 MB")
    },
  })
})
