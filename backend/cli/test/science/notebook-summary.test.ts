import { describe, expect, test } from "bun:test"
import { summarizeRun } from "../../src/science/notebook/summary"
import type { ExecuteResult, KernelOutput } from "../../src/science/kernel/types"

const run = (outputs: KernelOutput[], extra: Partial<ExecuteResult> = {}): ExecuteResult => ({
  ok: true,
  outputs,
  stdout: "",
  stderr: "",
  ...extra,
})
const stream = (text: string, name: "stdout" | "stderr" = "stdout"): KernelOutput => ({
  type: "stream",
  name,
  data: { "text/plain": text },
})

// 1x1 PNG header with width 640, height 480 patched in.
function png(w: number, h: number) {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write("IHDR", 12, "ascii")
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b.toString("base64")
}

describe("summarizeRun", () => {
  test("empty output gives empty line", () => {
    expect(summarizeRun(run([]))).toEqual({ line: "", errorLines: [] })
  })

  test("short result text/plain shown in full", () => {
    const r = summarizeRun(run([{ type: "result", data: { "text/plain": "0.8123" } }]))
    expect(r.line).toBe("0.8123")
    expect(r.errorLines).toEqual([])
  })

  test("short stdout shown in full", () => {
    expect(summarizeRun(run([stream("hello\n")])).line).toBe("hello")
  })

  test("long multi-line stdout collapses to one line with total count", () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n") + "\n"
    const { line } = summarizeRun(run([stream(text)]))
    expect(line.length).toBeLessThanOrEqual(120)
    expect(line).not.toContain("\n")
    expect(line).toContain("100 lines")
    expect(line).toContain("line 0")
  })

  test("10 MB stdout is fast and bounded", () => {
    const text = "x".repeat(99) + "\n"
    const big = text.repeat(100_000)
    const t = performance.now()
    const { line } = summarizeRun(run([stream(big)]))
    expect(performance.now() - t).toBeLessThan(50)
    expect(line.length).toBeLessThanOrEqual(120)
    expect(line).toContain("100000 lines")
  })

  test("10 MB single line is fast and bounded", () => {
    const big = "y".repeat(10_000_000)
    const t = performance.now()
    const { line } = summarizeRun(run([stream(big)]))
    expect(performance.now() - t).toBeLessThan(50)
    expect(line.length).toBeLessThanOrEqual(120)
  })

  test("DataFrame footer becomes rows x cols", () => {
    const text = "   a  b\n0  1  2\n1  3  4\n\n[150 rows x 7 columns]"
    expect(summarizeRun(run([{ type: "result", data: { "text/plain": text } }])).line).toBe("150 rows × 7 cols")
  })

  test("error: Name: message and key frames", () => {
    const tb = [
      "\u001b[0;31m---------------------------------------------------------------------------\u001b[0m",
      "\u001b[0;31mKeyError\u001b[0m                                  Traceback (most recent call last)",
      "File \u001b[0;32m/usr/lib/python3/site-packages/pandas/core/frame.py:3\u001b[0m, in \u001b[0;36mDataFrame.__getitem__\u001b[0;34m(self, key)\u001b[0m",
      "\u001b[1;32m      4\u001b[0m     indexer = self.columns.get_loc(key)",
      "Cell \u001b[0;32mIn[3], line 2\u001b[0m",
      "\u001b[1;32m      1\u001b[0m \u001b[38;5;28mimport\u001b[39m pandas",
      "\u001b[0;32m----> 2\u001b[0m df[\u001b[38;5;124m'\u001b[39m\u001b[38;5;124mdose\u001b[39m\u001b[38;5;124m'\u001b[39m]",
      "\u001b[0;31mKeyError\u001b[0m: 'dose'",
    ]
    const r = summarizeRun(
      run([{ type: "error", error: { name: "KeyError", message: "'dose'", traceback: tb } }], { ok: false }),
    )
    expect(r.line).toBe("KeyError: 'dose'")
    expect(r.errorLines[0]).toBe("KeyError: 'dose'")
    expect(r.errorLines.length).toBeLessThanOrEqual(5)
    expect(r.errorLines.some((l) => l.includes("Cell In[3], line 2"))).toBe(true)
    expect(r.errorLines.some((l) => l.includes("df['dose']"))).toBe(true)
    expect(r.errorLines.join("\n")).not.toContain("\u001b")
  })

  test("error without traceback and long message is bounded", () => {
    const r = summarizeRun(
      run([{ type: "error", error: { name: "ValueError", message: "m".repeat(500) } }], { ok: false }),
    )
    expect(r.line.length).toBeLessThanOrEqual(120)
    expect(r.errorLines[0]!.startsWith("ValueError: ")).toBe(true)
  })

  test("image gives PNG size from header", () => {
    const r = summarizeRun(run([{ type: "display", data: { "image/png": png(640, 480), "text/plain": "<Figure>" } }]))
    expect(r.line).toBe("image (PNG, 640x480)")
  })

  test("image with unreadable data omits size", () => {
    expect(summarizeRun(run([{ type: "display", data: { "image/png": "abc" } }])).line).toBe("image (PNG)")
  })

  test("HTML-only gives HTML output", () => {
    expect(summarizeRun(run([{ type: "display", data: { "text/html": "<b>x</b>" } }])).line).toBe("HTML output")
  })

  test("falls back to result.stdout when no outputs", () => {
    expect(summarizeRun(run([], { stdout: "hi\n" })).line).toBe("hi")
  })

  test("kernel-style traceback keeps the <python> frame", () => {
    const tb = [
      "Traceback (most recent call last):",
      '  File "<python>", line 2, in <module>',
      '  File ".../frame.py", line 3, in __getitem__',
      "    indexer = self.columns.get_loc(key)",
      "KeyError: 'dose'",
    ]
    const r = summarizeRun(
      run([{ type: "error", error: { name: "KeyError", message: "'dose'", traceback: tb } }], { ok: false }),
    )
    expect(r.errorLines).toEqual(["KeyError: 'dose'", 'File "<python>", line 2, in <module>'])
  })

  test("no cell frame falls back to last traceback lines", () => {
    const tb = [
      "Traceback (most recent call last):",
      '  File "/a/one.py", line 1, in f',
      '  File "/a/two.py", line 3, in g',
      "    x = y[k]",
      "KeyError: 'k'",
    ]
    const r = summarizeRun(
      run([{ type: "error", error: { name: "KeyError", message: "'k'", traceback: tb } }], { ok: false }),
    )
    expect(r.errorLines[0]).toBe("KeyError: 'k'")
    expect(r.errorLines.length).toBe(4)
    expect(r.errorLines.at(-1)).toBe("x = y[k]")
    expect(r.errorLines.join("\n")).not.toContain("Traceback (most")
  })
})
