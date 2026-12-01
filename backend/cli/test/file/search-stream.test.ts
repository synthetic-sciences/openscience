import { expect, test } from "bun:test"
import { searchStream } from "../../src/file/search-stream"

async function* source() {
  for (let i = 0; i < 40_000; i++) yield `samples/group-${i % 137}/row-${i}.csv`
  yield ".cache/report/draft.md"
  yield "report/notes.md"
  yield "report.md"
}

test("streams the full population, deduplicates ancestor directories and ranks shallow paths", async () => {
  const signal = new AbortController().signal
  expect(await searchStream(source(), { query: "row-39999", kind: "file", limit: 2, signal })).toEqual([
    "samples/group-132/row-39999.csv",
  ])
  expect(await searchStream(source(), { query: "report", kind: "directory", limit: 2, signal })).toEqual([
    "report/",
    ".cache/report/",
  ])
  expect(await searchStream(source(), { query: "", kind: "all", limit: 3, signal })).toEqual([
    "report/",
    "samples/",
    "report.md",
  ])
})

test("an aborted search stops its generator and releases it", async () => {
  const controller = new AbortController()
  let released = false
  async function* entries() {
    try {
      yield "first.txt"
      controller.abort()
      yield "second.txt"
    } finally {
      released = true
    }
  }
  await expect(
    searchStream(entries(), { query: "t", kind: "file", limit: 10, signal: controller.signal }),
  ).rejects.toThrow()
  expect(released).toBe(true)
})
