import { describe, expect, spyOn, test } from "bun:test"
import * as fs from "fs/promises"
import path from "path"
import { Instance } from "../../src/project/instance"
import { ReadTool } from "../../src/tool/read"
import type { Tool } from "../../src/tool/tool"
import { tmpdir } from "../fixture/fixture"
import { readImageDimensions } from "../../src/util/image"
import { Literature } from "../../src/research/literature"
import { PdfPage } from "../../src/util/pdf-page"
import { densePdf, lockedPdf, noisePdf, textPdf } from "../fixture/pdf"

type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof ReadTool.init>>["execute"]>>

const ctx: Tool.Context = {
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

async function opened<T>(
  pages: string[][] | string,
  run: (read: (args?: object) => Promise<Opened>) => Promise<T>,
  extra = {},
) {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await fs.writeFile(path.join(dir, "paper.pdf"), typeof pages === "string" ? pages : textPdf(pages), "latin1")
    },
  })
  return await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const tool = await ReadTool.init()
      return run((args = {}) =>
        tool.execute({ filePath: path.join(tmp.path, "paper.pdf"), ...args }, { ...ctx, extra }),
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
      expect(output).toContain("page=2")
    }))

  test("points to the pages of a PDF with no text, and attaches nothing", () =>
    opened([[], [], []], async (read) => {
      const result = await read()
      expect(result.attachments ?? []).toEqual([])
      expect(result.output).toContain("3 pages")
      expect(result.output).toContain("No text could be extracted")
      expect(result.output).toContain("page=1")
    }))
})

describe("looking at a PDF page", () => {
  const image = (result: Opened) => {
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments![0].mime).toBe("image/png")
    const bytes = Buffer.from(result.attachments![0].url.split(",")[1], "base64")
    return { bytes, ...readImageDimensions(bytes)! }
  }

  test("returns that page as an image", () =>
    opened([page(1, 2), [], page(3, 30)], async (read) => {
      const result = await read({ page: 3 })
      const shown = image(result)
      expect([shown.width, shown.height]).toEqual([1275, 1650])
      expect(result.output).toContain("Page 3 of 3")
      // A page with writing on it holds more than a blank one.
      expect(shown.bytes.length).toBeGreaterThan(image(await read({ page: 2 })).bytes.length * 2)
    }))

  test("says how many pages there are when asked for one past the end", () =>
    opened([page(1, 2), page(2, 2)], async (read) => {
      await expect(read({ page: 9 })).rejects.toThrow("has 2 pages")
    }))

  test("keeps a poster within the size providers accept", () =>
    opened(textPdf([page(1, 5)], [2384, 3370]), async (read) => {
      const shown = image(await read({ page: 1 }))
      expect(Math.max(shown.width, shown.height)).toBeLessThanOrEqual(2_000)
      expect(Math.max(shown.width, shown.height)).toBeGreaterThan(1_900)
    }))

  test("keeps a colour scan small enough for every route", () =>
    opened(noisePdf(), async (read) => {
      const shown = image(await read({ page: 1 }))
      expect(shown.bytes.length).toBeLessThanOrEqual(1024 * 1024)
      expect(shown.width).toBeGreaterThan(300)
    }))

  test("reports a file that is not a readable PDF", () =>
    opened("%PDF-1.4\nnothing here", async (read) => {
      await expect(read({ page: 1 })).rejects.toThrow("could not be opened")
    }))

  test("is refused for a file that has no pages", async () => {
    await using tmp = await tmpdir({ init: (dir) => fs.writeFile(path.join(dir, "notes.txt"), "hello") })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const tool = await ReadTool.init()
        const read = tool.execute({ filePath: path.join(tmp.path, "notes.txt"), page: 1 }, ctx)
        await expect(read).rejects.toThrow("only to a PDF")
      },
    })
  })
})

describe("a PDF that is hard to read", () => {
  const MEGABYTE = 1024 * 1024

  test("over 32 MB still gives its text and its pages", () =>
    opened(textPdf([page(1, 2)], undefined, 33 * MEGABYTE), async (read) => {
      expect((await read()).output).toContain("page 1 line 2 of text")
      expect((await read({ page: 1 })).attachments).toHaveLength(1)
    }))

  test("over 256 MB is refused before it is read", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const handle = await fs.open(path.join(dir, "huge.pdf"), "w")
        await handle.write("%PDF-1.7\n")
        await handle.truncate(256 * MEGABYTE + 1)
        await handle.close()
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const tool = await ReadTool.init()
        for (const args of [{}, { page: 1 }])
          await expect(tool.execute({ filePath: path.join(tmp.path, "huge.pdf"), ...args }, ctx)).rejects.toThrow(
            "PDF too large to read",
          )
      },
    })
  })

  test("is read from a private copy, so swapping the file after the check changes nothing", () =>
    opened([page(1, 2)], async (read) => {
      const extract = spyOn(Literature, "extract")
      const render = spyOn(PdfPage, "render")
      try {
        await read()
        await read({ page: 1 })
        const used = [extract.mock.calls[0][0], render.mock.calls[0][0]]
        for (const file of used) {
          expect(path.basename(file)).not.toBe("paper.pdf")
          expect(await Bun.file(file).exists()).toBe(false)
        }
      } finally {
        extract.mockRestore()
        render.mockRestore()
      }
    }))

  test("that needs a password says so, for its text and its pages", () =>
    opened(lockedPdf(), async (read) => {
      const { output } = await read()
      expect(output).toContain("password")
      expect(output).not.toContain("page=1")
      await expect(read({ page: 1 })).rejects.toThrow("password")
    }))

  const dense = async <T>(run: (file: string) => Promise<T>) => {
    await using tmp = await tmpdir({
      init: (dir) => fs.writeFile(path.join(dir, "dense.pdf"), densePdf(60_000), "latin1"),
    })
    return await run(path.join(tmp.path, "dense.pdf"))
  }

  test("does not hold up the app while a page is drawn, and stops when asked", () =>
    dense(async (file) => {
      const stop = new AbortController()
      const began = performance.now()
      const drawing = PdfPage.render(file, 1, { signal: stop.signal }).then(
        () => "drawn",
        (error: Error) => error.name,
      )
      await Bun.sleep(1_000)
      stop.abort()
      expect(await drawing).toBe("AbortError")
      expect(performance.now() - began).toBeLessThan(3_000)
    }))

  test("is given up on when a page takes too long", () =>
    dense(async (file) => {
      await expect(PdfPage.render(file, 1, { timeout: 1_000 })).rejects.toThrow("took longer than 1 second")
    }))
})
