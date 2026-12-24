import z from "zod"
import { NotebookSeen } from "@/science/notebook/seen"
import { NotebookTracker } from "@/science/notebook/tracker"
import * as fs from "fs"
import * as path from "path"
import { pipeline } from "node:stream/promises"
import { Tool } from "./tool"
import { displayPath } from "./display-path"
import { LSP } from "../lsp"
import { FileTime } from "../file/time"
import DESCRIPTION from "./read.txt"
import { Identifier } from "../id/id"
import { assertExternalDirectory, isAuthorizedPath, sessionToolDirectory } from "./external-directory"
import { InstructionPrompt } from "../session/instruction"
import { MessageV2 } from "../session/message-v2"
import { readImageDimensions } from "../util/image"
import { SafeFileIO } from "@/file/safe-io"
import { Literature } from "../research/literature"
import { PdfPage } from "../util/pdf-page"
import { Global } from "../global"

// A PDF is read a section at a time, whatever the context window: the whole
// document in one request once filled a small one over and over.
const MAX_PDF_TEXT_CHARS = 100_000
const MAX_PDF_LINE_LENGTH = 1_000

/** The most text one section holds: about 25,000 tokens, and never more than a
 * quarter of a small model's window, at four characters a token. */
function pdfTextChars(ctx: Tool.Context) {
  const model = ctx.extra?.model as { limit?: { context?: number } } | undefined
  const context = model?.limit?.context
  return context && context > 0 ? Math.min(MAX_PDF_TEXT_CHARS, context) : MAX_PDF_TEXT_CHARS
}

/** A line as extracted, broken at a space where one is too long to return.
 * An extractor can give a page as a single line, and a cut one is lost. */
function pdfLines(text: string) {
  return text.split("\n").flatMap((line) => {
    if (line.length <= MAX_PDF_LINE_LENGTH) return [line]
    return line.match(new RegExp(`.{1,${MAX_PDF_LINE_LENGTH}}(?:\\s|$)|.{1,${MAX_PDF_LINE_LENGTH}}`, "gu")) ?? [line]
  })
}

/** Page numbers as ranges: 2, 4-5. */
function pageRanges(pages: number[]) {
  const ranges: [number, number][] = []
  for (const page of pages) {
    const last = ranges.at(-1)
    if (last && last[1] === page - 1) last[1] = page
    else ranges.push([page, page])
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(", ")
}

/** A copy of the approved file for tools that take a path. They open it after
 * the check, when another process could have put a link to a file outside the
 * approved folder in its place. Nothing when the file does not exist. */
export async function privateCopy(filepath: string, maxBytes: number) {
  const source = await SafeFileIO.open(filepath, { maxBytes }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!source) return undefined
  const folder = await fs.promises.mkdtemp(path.join(Global.Path.state, "pdf-")).catch(async (error) => {
    await source.close()
    throw error
  })
  const remove = () => fs.promises.rm(folder, { recursive: true, force: true })
  const file = path.join(folder, "document.pdf")
  // Bun 1.3 never finishes a `Bun.write` of a response over this stream.
  await pipeline(source.stream(), fs.createWriteStream(file)).catch(async (error) => {
    await remove()
    throw error
  })
  return { file, [Symbol.asyncDispose]: remove }
}

/** One section of a PDF's text, or nothing when extraction fails. Lines are counted over the text with its page marks. */
async function pdfSection(filepath: string, offset: number, limit: number, max: number, signal?: AbortSignal) {
  const extracted = await Literature.extract(filepath, signal).catch((error: unknown) => {
    signal?.throwIfAborted()
    return /password|encrypt/i.test(error instanceof Error ? error.message : "") ? ("locked" as const) : undefined
  })
  if (extracted === "locked")
    return { pages: undefined, about: PdfPage.LOCKED, truncated: false, output: PdfPage.LOCKED }
  if (!extracted) return undefined
  const count = `PDF: ${extracted.total} page${extracted.total === 1 ? "" : "s"}`
  if (!extracted.pages.length) {
    const about = `${count}. No text could be extracted: the pages are scans or figures. Call read again with page=1 to see the first one, and so on for the pages you need.`
    return { pages: extracted.total, about, truncated: false, output: about }
  }
  const lines = extracted.pages.flatMap((text, index) => [
    { page: index + 1, mark: true, text: `--- page ${index + 1} ---` },
    ...(text ? pdfLines(text) : ["(no text on this page)"]).map((line) => ({
      page: index + 1,
      mark: false,
      text: line,
    })),
  ])
  const blank = Array.from({ length: extracted.total }, (_, index) => index + 1).filter(
    (page) => !extracted.pages[page - 1],
  )
  const taken: string[] = []
  let size = 0
  for (const line of lines.slice(offset, offset + Math.max(1, limit))) {
    if (taken.length && size + line.text.length + 1 > max) break
    taken.push(line.text)
    size += line.text.length + 1
  }
  const first = lines[offset]
  const next = offset + taken.length
  const truncated = next < lines.length && taken.length > 0
  const about = [
    `${count}, ${lines.length.toLocaleString("en-US")} lines of text extracted with ${extracted.tool}.`,
    first
      ? `This section: lines ${offset + 1}-${next}, page${first.page === lines[next - 1].page ? ` ${first.page}` : `s ${first.page}-${lines[next - 1].page}`}.`
      : `Offset ${offset} is past the end.`,
    ...(blank.length
      ? [
          `No text on page${blank.length === 1 ? "" : "s"} ${pageRanges(blank)}: scans or figures. Call read with page=${blank[0]} to see ${blank.length === 1 ? "it" : "the first, and so on for those you need"}.`,
        ]
      : []),
    "Figures and layout are not in the text: call read with page=N to see page N.",
  ].join(" ")
  const body = first && !first.mark ? [`--- page ${first.page} (continued) ---`, ...taken] : taken
  return {
    pages: extracted.total,
    about,
    truncated,
    output: [
      about,
      ...(body.length ? [body.join("\n")] : []),
      truncated
        ? `(More text follows. Call read again with offset=${next} to continue on page ${lines[next].page}, or use literature read with a query to find a passage.)`
        : "(End of the PDF's text.)",
    ].join("\n\n"),
  }
}

const DEFAULT_READ_LIMIT = 2000
const MAX_LINE_LENGTH = 2000
const MAX_BYTES = 50 * 1024
// Bound base64 attachments before encoding so one file cannot exhaust the
// local process or provider request budget.
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
/** The bundled extractor and renderer hold the whole document in memory. */
export const MAX_PDF_BYTES = 256 * 1024 * 1024
// Anthropic rejects images with any dimension > 2000px in multi-image turns.
const MAX_IMAGE_DIMENSION = 2000

function usesAnthropicImageLimit(ctx: Tool.Context) {
  const model = ctx.extra?.model as { providerID?: unknown; id?: unknown; modelID?: unknown } | undefined
  const provider = String(model?.providerID ?? "").toLowerCase()
  const id = String(model?.id ?? model?.modelID ?? "").toLowerCase()
  return provider === "anthropic" || id.includes("anthropic/") || id.includes("claude")
}

async function missing(filepath: string): Promise<never> {
  const dir = path.dirname(filepath)
  const base = path.basename(filepath).toLowerCase()
  const suggestions: string[] = []
  const entries = await fs.promises.opendir(dir).catch(() => undefined)
  if (entries) {
    const visited = { count: 0 }
    for await (const entry of entries) {
      if (visited.count++ >= 10_000 || suggestions.length >= 3) break
      const name = entry.name.toLowerCase()
      if (!name.includes(base) && !base.includes(name)) continue
      suggestions.push(path.join(dir, entry.name))
    }
  }
  if (suggestions.length) {
    throw new Error(`File not found: ${filepath}\n\nDid you mean one of these?\n${suggestions.join("\n")}`)
  }
  throw new Error(`File not found: ${filepath}`)
}

async function textWindow(filepath: string, offset: number, limit: number) {
  if (isBinaryFile(filepath, new Uint8Array())) throw new Error(`Cannot read binary file: ${filepath}`)
  const source = await SafeFileIO.open(filepath)
  const reader = source.stream().getReader()
  const decoder = new TextDecoder()
  const state = {
    binaryChecked: false,
    bytes: 0,
    clipped: false,
    hasMore: false,
    line: "",
    lineNumber: 0,
    lineWide: false,
    raw: [] as string[],
    stopped: false,
    truncatedByBytes: false,
  }
  const append = (value: string) => {
    const remaining = MAX_LINE_LENGTH - state.line.length
    if (remaining > 0) state.line += value.slice(0, remaining)
    if (value.length > remaining) state.lineWide = true
  }
  const finishLine = () => {
    const current = state.lineNumber++
    if (current < offset) {
      state.line = ""
      state.lineWide = false
      return false
    }
    if (state.raw.length >= limit) {
      state.hasMore = true
      return true
    }
    const plain = state.line.endsWith("\r") ? state.line.slice(0, -1) : state.line
    const line = state.lineWide ? `${plain}...` : plain
    const size = Buffer.byteLength(line, "utf8") + (state.raw.length ? 1 : 0)
    if (state.bytes + size > MAX_BYTES) {
      state.truncatedByBytes = true
      state.hasMore = true
      return true
    }
    if (state.lineWide) state.clipped = true
    state.raw.push(line)
    state.bytes += size
    state.line = ""
    state.lineWide = false
    return false
  }
  const consume = (value: string) => {
    const cursor = { value: 0 }
    while (cursor.value < value.length) {
      const newline = value.indexOf("\n", cursor.value)
      const end = newline === -1 ? value.length : newline
      append(value.slice(cursor.value, end))
      if (newline === -1) return false
      if (finishLine()) return true
      cursor.value = newline + 1
    }
    return false
  }
  try {
    while (!state.stopped) {
      const chunk = await reader.read()
      if (chunk.done) {
        const flushed = consume(decoder.decode())
        // A trailing newline ends the last line rather than starting one, so
        // finishing unconditionally appends a phantom empty line: every line
        // number shifts, including the total reported to the model.
        const pending = state.line.length > 0 || state.lineWide
        state.stopped = flushed || (pending && finishLine())
        break
      }
      if (!state.binaryChecked) {
        state.binaryChecked = true
        if (isBinaryFile(filepath, chunk.value.subarray(0, 4_096))) {
          throw new Error(`Cannot read binary file: ${filepath}`)
        }
      }
      state.stopped = consume(decoder.decode(chunk.value, { stream: true }))
    }
    if (state.hasMore) await reader.cancel()
    return {
      raw: state.raw,
      clipped: state.clipped,
      hasMoreLines: state.hasMore,
      totalLines: state.lineNumber,
      truncatedByBytes: state.truncatedByBytes,
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

interface Metadata {
  preview: string
  truncated: boolean
  pages?: number
  image?: { mime: string; bytes: number; width?: number; height?: number }
  loaded?: string[]
}

export const ReadTool = Tool.define("read", {
  description: DESCRIPTION,
  parameters: z.object({
    filePath: z.string().describe("The path to the file to read"),
    offset: z.coerce
      .number()
      .int()
      .nonnegative()
      .describe("The line number to start reading from (0-based)")
      .optional(),
    limit: z.coerce
      .number()
      .int()
      .nonnegative()
      .max(10_000)
      .describe("The number of lines to read (defaults to 2000)")
      .optional(),
    page: z.coerce
      .number()
      .int()
      .positive()
      .describe("PDF only: return this page (from 1) as an image instead of text")
      .optional(),
  }),
  async execute(params, ctx) {
    const directory = await sessionToolDirectory(ctx)
    const requested = path.isAbsolute(params.filePath) ? params.filePath : path.resolve(directory, params.filePath)
    const retained = isAuthorizedPath(ctx.extra?.["fileAuthorization"]) ? ctx.extra?.["fileAuthorization"] : undefined
    if (retained && retained.path !== requested) {
      throw new Error("Retained file authorization does not match the requested path")
    }
    using owned = retained
      ? undefined
      : await assertExternalDirectory(ctx, requested, {
          bypass: Boolean(ctx.extra?.["bypassCwdCheck"]),
          access: "read",
        })
    const authorized = retained ?? owned
    let filepath = authorized?.path ?? requested

    if (!retained && !authorized?.managedToolOutput) {
      await ctx.ask({
        permission: "read",
        patterns: [filepath],
        always: ["*"],
        metadata: {},
      })
    }

    filepath = (await authorized?.revalidate()) ?? filepath
    const title = await displayPath(filepath, ctx.sessionID)

    const file = Bun.file(filepath)
    // Exclude SVG (XML-based) and vnd.fastbidsheet (.fbs extension, commonly FlatBuffers schema files)
    const isImage =
      file.type.startsWith("image/") && file.type !== "image/svg+xml" && file.type !== "image/vnd.fastbidsheet"
    const isPdf = file.type === "application/pdf"
    if (params.page !== undefined && !isPdf) throw new Error("`page` applies only to a PDF.")
    if (isImage || isPdf) {
      const limit = isPdf ? MAX_PDF_BYTES : MAX_ATTACHMENT_BYTES
      const tooLarge = (error: unknown): never => {
        if (!(error instanceof SafeFileIO.LimitError)) throw error
        throw new Error(
          isPdf
            ? `PDF too large to read (${error.size} bytes > ${limit}). Split it and read the part you need.`
            : `Image too large to attach (${error.size} bytes > ${limit}). ` +
                `The harness caps base64 attachments at 32 MiB. Crop or downscale the image.`,
        )
      }
      await using pdf = isPdf ? await privateCopy(filepath, limit).catch(tooLarge) : undefined
      const image = isImage ? await SafeFileIO.optional(filepath, { maxBytes: limit }).catch(tooLarge) : undefined
      if (!pdf && !image) return missing(filepath)
      const fileBytes = image?.bytes ?? Buffer.alloc(0)
      const instructions = await InstructionPrompt.resolve(ctx.messages, filepath, ctx.messageID)
      const mime = file.type
      const dims = isImage ? readImageDimensions(fileBytes) : undefined
      if (isImage) {
        if (usesAnthropicImageLimit(ctx) && dims && Math.max(dims.width, dims.height) > MAX_IMAGE_DIMENSION) {
          throw new Error(
            `Image too large to attach (${dims.width}x${dims.height}). ` +
              `Anthropic's API rejects any image dimension > ${MAX_IMAGE_DIMENSION}px in multi-image requests, ` +
              `which would poison the entire session. Downscale first, e.g.:\n` +
              `  magick "${filepath}" -resize ${MAX_IMAGE_DIMENSION - 200}x${MAX_IMAGE_DIMENSION - 200}\\> "${filepath}"`,
          )
        }
      }
      if (pdf && params.page !== undefined) {
        const shown = await PdfPage.render(pdf.file, params.page, { signal: ctx.abort })
        const msg = `Page ${params.page} of ${shown.pages}, as an image (${shown.width}×${shown.height}).`
        return {
          title,
          output: msg,
          metadata: {
            preview: msg,
            truncated: false,
            pages: shown.pages,
            image: { mime: "image/png", bytes: shown.png.byteLength, width: shown.width, height: shown.height },
          } as Metadata,
          attachments: [
            {
              id: Identifier.ascending("part"),
              sessionID: ctx.sessionID,
              messageID: ctx.messageID,
              type: "file",
              mime: "image/png",
              filename: `${path.basename(filepath, path.extname(filepath))}-page-${params.page}.png`,
              url: `data:image/png;base64,${shown.png.toString("base64")}`,
            },
          ],
        }
      }
      const section = pdf
        ? await pdfSection(
            pdf.file,
            params.offset ?? 0,
            params.limit ?? DEFAULT_READ_LIMIT,
            pdfTextChars(ctx),
            ctx.abort,
          )
        : undefined
      const msg = isPdf
        ? (section?.about ?? "The PDF's text could not be extracted. Call read with page=1 to see its first page.")
        : dims
          ? `Image read successfully: ${dims.width}×${dims.height} ${mime.replace("image/", "").toUpperCase()}, ${Math.max(1, Math.round(fileBytes.byteLength / 1024))} KB.`
          : "Image read successfully"
      return {
        title,
        output: section?.output ?? msg,
        metadata: {
          preview: msg,
          truncated: section?.truncated ?? false,
          ...(section ? { pages: section.pages } : {}),
          // What was looked at, for the trace: a schematic review that says
          // "10/10" can be checked against the file it judged.
          ...(isImage
            ? {
                image: {
                  mime,
                  bytes: fileBytes.byteLength,
                  ...(dims ? { width: dims.width, height: dims.height } : {}),
                },
              }
            : {}),
          ...(instructions.length > 0 && { loaded: instructions.map((i) => i.filepath) }),
        },
        attachments: isImage
          ? [
              {
                id: Identifier.ascending("part"),
                sessionID: ctx.sessionID,
                messageID: ctx.messageID,
                type: "file",
                mime,
                url: `data:${mime};base64,${Buffer.from(fileBytes).toString("base64")}`,
              },
            ]
          : [],
      }
    }

    const limit = params.limit ?? DEFAULT_READ_LIMIT
    const offset = params.offset || 0
    const window = await textWindow(filepath, offset, limit).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return missing(filepath)
      throw error
    })
    const instructions = await InstructionPrompt.resolve(ctx.messages, filepath, ctx.messageID)
    const raw = window.raw

    const content = raw.map((line, index) => {
      return `${(index + offset + 1).toString().padStart(5, "0")}| ${line}`
    })
    const preview = raw.slice(0, 20).join("\n")

    let output = "<file>\n"
    output += content.join("\n")

    const totalLines = window.totalLines
    const lastReadLine = offset + raw.length
    const hasMoreLines = window.hasMoreLines
    const truncated = hasMoreLines || window.truncatedByBytes

    if (window.truncatedByBytes) {
      output += `\n\n(Output truncated at ${MAX_BYTES} bytes. Use 'offset' parameter to read beyond line ${lastReadLine})`
    } else if (hasMoreLines) {
      output += `\n\n(File has more lines. Use 'offset' parameter to read beyond line ${lastReadLine})`
    } else {
      output += `\n\n(End of file - total ${totalLines} lines)`
    }
    output += "\n</file>"

    // just warms the lsp client
    if (!ctx.extra?.["skipLSP"]) LSP.touchFile(filepath, false)
    FileTime.read(ctx.sessionID, filepath)
    // Only a read that returned the whole file, unclipped, shows every cell;
    // anything less leaves the cells unseen. Hash what was returned, not a re-read.
    const whole = offset === 0 && !hasMoreLines && !window.truncatedByBytes && !window.clipped
    await NotebookSeen.observe(ctx.sessionID, filepath, whole ? raw.join("\n") : null).catch(() => {})
    // What the agent read is the baseline for the first save after a server start.
    if (whole) await NotebookTracker.remember(filepath, raw.join("\n")).catch(() => {})

    if (instructions.length > 0) {
      output += `\n\n<system-reminder>\n${instructions.map((i) => i.content).join("\n\n")}\n</system-reminder>`
    }

    return {
      title,
      output,
      metadata: {
        preview,
        truncated,
        ...(instructions.length > 0 && { loaded: instructions.map((i) => i.filepath) }),
      },
    }
  },
})

function isBinaryFile(filepath: string, buffer: Uint8Array): boolean {
  const ext = path.extname(filepath).toLowerCase()
  // binary check for common non-text extensions
  switch (ext) {
    case ".zip":
    case ".tar":
    case ".gz":
    case ".exe":
    case ".dll":
    case ".so":
    case ".class":
    case ".jar":
    case ".war":
    case ".7z":
    case ".doc":
    case ".docx":
    case ".xls":
    case ".xlsx":
    case ".ppt":
    case ".pptx":
    case ".odt":
    case ".ods":
    case ".odp":
    case ".bin":
    case ".dat":
    case ".obj":
    case ".o":
    case ".a":
    case ".lib":
    case ".wasm":
    case ".pyc":
    case ".pyo":
      return true
    default:
      break
  }

  const fileSize = buffer.byteLength
  if (fileSize === 0) return false

  const bufferSize = Math.min(4096, fileSize)
  const bytes = buffer.subarray(0, bufferSize)

  let nonPrintableCount = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return true
    if (bytes[i] < 9 || (bytes[i] > 13 && bytes[i] < 32)) {
      nonPrintableCount++
    }
  }
  // If >30% non-printable characters, consider it binary
  return nonPrintableCount / bytes.length > 0.3
}
