import type { ExecuteResult, KernelOutput } from "../kernel/types"

/**
 * One-line summary of a cell run, plus the key lines of an error. Pure and
 * bounded: it never walks more than the text it needs, so a multi-megabyte
 * stdout costs a newline scan and a few small slices.
 */

const MAX_LINE = 120
const MAX_ERROR_LINES = 5
const HEAD = 10
const TAIL = 5
const PIECE = 200

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g
const FRAME = /File "<python>"|Cell In\[\d+\]|Input In \[\d+\]|<ipython-input-|<stdin>|<cell/
const DATAFRAME = /\[(\d+) rows x (\d+) columns\]\s*$/

const stripAnsi = (s: string) => s.replace(ANSI, "")
const collapse = (s: string) => s.replace(/\s+/g, " ").trim()

function clip(s: string, max = MAX_LINE) {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)) + "…"
}

/** Summarise free text: head/tail lines, total count, collapsed to one line. */
function summarizeText(text: string): string {
  let end = text.length
  while (end > 0 && /\s/.test(text[end - 1]!)) end--
  if (end === 0) return ""

  // Line count and offsets of the first HEAD line starts, without splitting.
  let count = 1
  const starts: number[] = [0]
  for (let i = text.indexOf("\n"); i !== -1 && i < end; i = text.indexOf("\n", i + 1)) {
    count++
    if (starts.length < HEAD) starts.push(i + 1)
  }

  const slice = (from: number, to: number) => text.slice(from, Math.min(to, from + PIECE))
  const lineAt = (idx: number) => {
    const from = starts[idx]!
    const nl = text.indexOf("\n", from)
    return slice(from, nl === -1 || nl > end ? end : nl)
  }

  if (count === 1) return clip(collapse(slice(0, end)))

  const head: string[] = []
  for (let i = 0; i < Math.min(count, HEAD); i++) head.push(lineAt(i))
  let body = head.join(" | ")
  if (count > HEAD) {
    const tail: string[] = []
    let pos = end
    for (let i = 0; i < Math.min(TAIL, count - HEAD); i++) {
      const nl = text.lastIndexOf("\n", pos - 1)
      const from = nl + 1
      tail.unshift(slice(from, pos))
      pos = nl
      if (nl <= 0) break
    }
    body += " … " + tail.join(" | ")
  }
  const suffix = ` [${count} lines]`
  return clip(collapse(body), MAX_LINE - suffix.length) + suffix
}

function pngSize(b64: string): string {
  try {
    const bytes = Buffer.from(b64.slice(0, 48), "base64")
    if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString("ascii", 12, 16) === "IHDR") {
      return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`
    }
  } catch {}
  return ""
}

function errorSummary(error: NonNullable<KernelOutput["error"]>) {
  const head = `${error.name}: ${collapse(stripAnsi(error.message ?? ""))}`.replace(/: $/, "")
  const lines = (error.traceback ?? [])
    .flatMap((t) => stripAnsi(t).split("\n"))
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "")
  // Last frame that names the cell, with the code lines that follow it.
  let at = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (FRAME.test(lines[i]!)) {
      at = i
      break
    }
  }
  const key: string[] = []
  if (at >= 0) {
    key.push(lines[at]!)
    // Code lines shown under the frame, up to the next frame.
    for (let i = at + 1; i < lines.length && key.length < MAX_ERROR_LINES - 1; i++) {
      if (/^\s*File "/.test(lines[i]!)) break
      if (i === lines.length - 1 && lines[i]!.startsWith(error.name)) break
      key.push(lines[i]!)
    }
  } else {
    // No frame names the cell: the last few lines before "Name: message".
    let stop = lines.length
    if (stop > 0 && lines[stop - 1]!.startsWith(error.name)) stop--
    key.push(...lines.slice(Math.max(0, stop - 3), stop).filter((l) => !/^Traceback \(most/.test(l)))
  }
  return {
    line: clip(head),
    errorLines: [clip(head, 300), ...key.map((l) => clip(l.trim(), 300))].slice(0, MAX_ERROR_LINES),
  }
}

export function summarizeRun(result: ExecuteResult): { line: string; errorLines: string[] } {
  const outputs = result.outputs ?? []

  const err = outputs.find((o) => o.type === "error" && o.error)
  if (err?.error) return errorSummary(err.error)

  const text = (o: KernelOutput) => o.data?.["text/plain"]
  const image = (o: KernelOutput) => o.data?.["image/png"] ?? o.data?.["image/jpeg"]

  const res = [...outputs].reverse().find((o) => o.type === "result" && text(o) !== undefined)
  if (res) {
    const t = text(res)!
    const m = DATAFRAME.exec(t.length > 2000 ? t.slice(-2000) : t)
    if (m) return { line: `${m[1]} rows × ${m[2]} cols`, errorLines: [] }
    const s = summarizeText(t)
    if (s) return { line: s, errorLines: [] }
  }

  const img = outputs.find((o) => (o.type === "display" || o.type === "result") && image(o))
  if (img) {
    if (img.data?.["image/png"]) {
      const size = pngSize(img.data["image/png"])
      return { line: size ? `image (PNG, ${size})` : "image (PNG)", errorLines: [] }
    }
    return { line: "image (JPEG)", errorLines: [] }
  }

  const streamText = outputs
    .filter((o) => o.type === "stream" && o.name !== "stderr")
    .map((o) => text(o) ?? "")
    .join("")
  const out = streamText || result.stdout || ""
  if (out.trim()) return { line: summarizeText(out), errorLines: [] }

  const disp = outputs.find((o) => o.type === "display" && text(o) !== undefined && text(o)!.trim() !== "")
  if (disp && !disp.data?.["text/html"]) return { line: summarizeText(text(disp)!), errorLines: [] }
  if (outputs.some((o) => o.data?.["text/html"])) return { line: "HTML output", errorLines: [] }
  if (disp) return { line: summarizeText(text(disp)!), errorLines: [] }

  const errText =
    outputs
      .filter((o) => o.type === "stream" && o.name === "stderr")
      .map((o) => text(o) ?? "")
      .join("") ||
    result.stderr ||
    ""
  if (errText.trim()) return { line: summarizeText(stripAnsi(errText)), errorLines: [] }

  return { line: "", errorLines: [] }
}
