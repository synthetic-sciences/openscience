import path from "node:path"
import { fileURLToPath } from "node:url"
import { crc32, deflateSync } from "node:zlib"

export const PDF_PAGE_ARG = "__openscience_pdf_page__"

/** One page of a PDF drawn as an image, with the PDFium build this app ships,
 * so it needs no tool on the person's machine. PDFium draws a page in one
 * uninterruptible call, and a dense plot takes it minutes, so the work runs in
 * a process of its own: the app stays responsive, and the drawing can be
 * stopped. A worker thread would not do, because ending one leaves the call
 * running. */
export namespace PdfPage {
  const DPI = 150
  // Anthropic refuses an image over 2000px in a request with several images.
  const MAX_SIDE = 2_000
  // The managed route carries two megabytes of images in a request.
  const MAX_BYTES = 1024 * 1024
  const ATTEMPTS = 6
  const TIMEOUT = 30_000

  export const LOCKED =
    "The PDF is protected by a password, so neither its text nor its pages can be read. Ask the person for a copy without the password."

  export interface Image {
    png: Buffer
    width: number
    height: number
    pages: number
  }

  async function engine() {
    const { PDFiumLibrary } = await import("@hyzyla/pdfium")
    const { default: asset } = (await import("@hyzyla/pdfium/pdfium.wasm" as string, {
      with: { type: "file" },
    })) as { default: string }
    const file = asset.startsWith("file://") ? fileURLToPath(asset) : asset
    return PDFiumLibrary.init({ wasmBinary: await Bun.file(file).arrayBuffer() })
  }

  function png(rgba: Uint8Array, width: number, height: number) {
    const rows = Buffer.alloc((width * 3 + 1) * height)
    let to = 0
    let from = 0
    for (let y = 0; y < height; y++) {
      rows[to++] = 0
      for (let x = 0; x < width; x++, from += 4) {
        rows[to++] = rgba[from]
        rows[to++] = rgba[from + 1]
        rows[to++] = rgba[from + 2]
      }
    }
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data])
      const out = Buffer.alloc(body.length + 8)
      out.writeUInt32BE(data.length, 0)
      body.copy(out, 4)
      out.writeUInt32BE(crc32(body), body.length + 4)
      return out
    }
    const head = Buffer.alloc(13)
    head.writeUInt32BE(width, 0)
    head.writeUInt32BE(height, 4)
    head.set([8, 2, 0, 0, 0], 8) // 8 bits a channel, RGB
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", head),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ])
  }

  /** Draw one page of the PDF at `file`, counted from 1. */
  export async function render(
    file: string,
    page: number,
    options: { signal?: AbortSignal; timeout?: number } = {},
  ): Promise<Image> {
    options.signal?.throwIfAborted()
    const executable = path.basename(process.execPath).toLowerCase()
    const source = executable === "bun" || executable === "bun.exe"
    const limit = AbortSignal.timeout(options.timeout ?? TIMEOUT)
    const child = Bun.spawn(
      [
        process.execPath,
        ...(source ? [fileURLToPath(new URL("../bootstrap.ts", import.meta.url))] : []),
        PDF_PAGE_ARG,
        file,
        String(page),
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        killSignal: "SIGKILL",
        signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit,
      },
    )
    const [output, problem, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    options.signal?.throwIfAborted()
    if (code !== 0 && limit.aborted) {
      const seconds = (options.timeout ?? TIMEOUT) / 1_000
      throw new Error(
        `Drawing page ${page} took longer than ${seconds} second${seconds === 1 ? "" : "s"}, so it was stopped. The page is too complex to show; use its text instead.`,
      )
    }
    if (code !== 0) throw new Error(problem.trim() || `The PDF page could not be drawn (exit ${code}).`)
    const data = Buffer.from(output)
    const [width, height, pages] = [0, 4, 8].map((at) => data.readUInt32BE(at))
    return { png: data.subarray(12), width, height, pages }
  }

  /** The drawing process: writes the width, the height, the page count and the
   * PNG, or the reason it could not. */
  export async function run(args: string[]): Promise<number> {
    try {
      const image = await draw(await Bun.file(args[0]).bytes(), Number(args[1]))
      const head = Buffer.alloc(12)
      head.writeUInt32BE(image.width, 0)
      head.writeUInt32BE(image.height, 4)
      head.writeUInt32BE(image.pages, 8)
      await Bun.write(Bun.stdout, Buffer.concat([head, image.png]))
      return 0
    } catch (error) {
      await Bun.write(Bun.stderr, error instanceof Error ? error.message : String(error))
      return 1
    }
  }

  async function draw(bytes: Uint8Array, page: number): Promise<Image> {
    const library = await engine()
    try {
      const document = await library.loadDocument(bytes).catch((error: unknown) => {
        if (error instanceof Error && /password/i.test(error.message)) throw new Error(LOCKED)
        throw new Error(
          `The PDF could not be opened to show a page (${error instanceof Error ? error.message : String(error)}).`,
        )
      })
      try {
        const pages = document.getPageCount()
        if (page > pages)
          throw new Error(`The PDF has ${pages} page${pages === 1 ? "" : "s"}; there is no page ${page}.`)
        const source = document.getPage(page - 1)
        const size = source.getOriginalSize()
        let scale = Math.min(DPI / 72, (MAX_SIDE - 1) / Math.max(size.originalWidth, size.originalHeight))
        for (let attempt = 1; ; attempt++) {
          const drawn = await source.render({ scale, render: "bitmap" })
          const image = png(drawn.data, drawn.width, drawn.height)
          if (image.length <= MAX_BYTES || attempt === ATTEMPTS)
            return { png: image, width: drawn.width, height: drawn.height, pages }
          scale *= Math.sqrt(MAX_BYTES / image.length) * 0.95
        }
      } finally {
        document.destroy()
      }
    } finally {
      library.destroy()
    }
  }
}
