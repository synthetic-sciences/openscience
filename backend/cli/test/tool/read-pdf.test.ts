import { describe, expect, test } from "bun:test"
import * as fs from "fs/promises"
import path from "path"
import { Instance } from "../../src/project/instance"
import { ReadTool } from "../../src/tool/read"
import { tmpdir } from "../fixture/fixture"
import { textPdf } from "../fixture/pdf"

const ctx = {
  sessionID: "test",
  messageID: "",
  callID: "",
  agent: "research",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
}

const page = (number: number, lines: number) =>
  Array.from({ length: lines }, (_, index) => `page ${number} line ${index + 1} of text`)

async function opened<T>(pages: string[][], run: (read: (args?: object) => Promise<any>) => Promise<T>, extra = {}) {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await fs.writeFile(path.join(dir, "paper.pdf"), textPdf(pages), "latin1")
    },
  })
  return await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const tool = await ReadTool.init()
      return run((args = {}) =>
        tool.execute({ filePath: path.join(tmp.path, "paper.pdf"), ...args }, { ...ctx, extra } as any),
      )
    },
  })
}

describe("reading a PDF", () => {
  test("returns text with its page marks and never the document", () =>
    opened([page(1, 2), page(2, 2)], async (read) => {
      const result = await read()
      expect(result.attachments ?? []).toEqual([])
      expect(result.output).toContain("--- page 1 ---\npage 1 line 1 of text\npage 1 line 2 of text")
      expect(result.output).toContain("--- page 2 ---\npage 2 line 1 of text")
      expect(result.output).toContain("End of the PDF's text")
      expect(result.metadata.truncated).toBe(false)
    }))

  test("returns a section at a time, and each says where the next one starts", () =>
    opened(
      Array.from({ length: 100 }, (_, index) => page(index + 1, 50)),
      async (read) => {
        const seen: string[] = []
        let offset: number | undefined
        let reads = 0
        while (reads++ < 10) {
          const { output, metadata } = await read(offset === undefined ? {} : { offset })
          seen.push(...output.matchAll(/^page \d+ line \d+ of text$/gm).map((match: RegExpMatchArray) => match[0]))
          if (!metadata.truncated) break
          offset = Number(output.match(/offset=(\d+)/)![1])
        }
        expect(reads).toBeGreaterThan(2)
        expect(seen).toEqual(Array.from({ length: 100 }, (_, index) => page(index + 1, 50)).flat())
      },
    ))

  test("honours offset and limit, and names the page a section opens in", () =>
    opened([page(1, 10), page(2, 10)], async (read) => {
      const result = await read({ offset: 14, limit: 3 })
      expect(result.output).toContain("--- page 2 (continued) ---")
      expect(result.output.match(/^page \d+ line \d+ of text$/gm)).toEqual([
        "page 2 line 3 of text",
        "page 2 line 4 of text",
        "page 2 line 5 of text",
      ])
      expect(result.output).toContain("offset=17")
    }))

  test("says so when the offset is past the end", () =>
    opened([page(1, 3)], async (read) => {
      const result = await read({ offset: 15_000 })
      expect(result.output).toContain("past the end")
      expect(result.output).not.toContain("page 1 line 1")
      expect(result.metadata.truncated).toBe(false)
    }))

  // 90,000 characters, more than a dense 33-page paper holds.
  const long = Array.from({ length: 20 }, () => Array.from({ length: 50 }, () => "i".repeat(90)))

  test("returns a whole paper in one read", () =>
    opened(long, async (read) => {
      const result = await read()
      expect(result.output.match(/i{90}/g)).toHaveLength(1_000)
      expect(result.metadata.truncated).toBe(false)
    }))

  test("bounds a section by size however many lines are asked for", () =>
    opened([...long, ...long], async (read) => {
      const result = await read({ limit: 10_000 })
      expect(result.output.length).toBeGreaterThan(95_000)
      expect(result.output.length).toBeLessThan(102_000)
      expect(result.output).toMatch(/offset=\d+/)
    }))

  test("keeps a section to a quarter of a small model's window", () =>
    opened(
      long,
      async (read) => {
        const result = await read()
        expect(result.output.length).toBeLessThan(34_000)
        expect(result.output).toMatch(/offset=\d+/)
      },
      { model: { limit: { context: 32_000 } } },
    ))

  test("lists every page without text, the last ones included", () =>
    opened([page(1, 2), [], page(3, 2), [], []], async (read) => {
      const { output } = await read()
      expect(output).toContain("5 pages")
      expect(output).toContain("No text on pages 2, 4-5")
      expect(output).toContain("pdftoppm")
    }))

  test("attaches a PDF that has no text at all, since there are no lines to read", () =>
    opened([[], []], async (read) => {
      const result = await read()
      expect(result.attachments?.[0].mime).toBe("application/pdf")
      expect(result.output).toContain("No text could be extracted")
    }))
})
