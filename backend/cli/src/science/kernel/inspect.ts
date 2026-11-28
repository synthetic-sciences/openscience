import type { ChildProcess } from "child_process"

/**
 * Wait for the next frame between `start` and `end` on a worker's stdout whose
 * body `accept`s, starting from `initial` (output already read past the
 * previous frame). Resolves the body, or undefined on timeout or process
 * exit; never rejects. Frames that are not accepted are skipped.
 */
export function readFrame(input: {
  proc: ChildProcess
  start: string
  end: string
  timeoutMs: number
  initial?: string
  accept?: (body: string) => boolean
}): Promise<string | undefined> {
  const { proc, start, end } = input
  return new Promise((resolve) => {
    let buffer = ""
    let done = false
    const finish = (value: string | undefined) => {
      if (done) return
      done = true
      clearTimeout(timer)
      proc.stdout?.off("data", onData)
      proc.off("exit", onExit)
      resolve(value)
    }
    const scan = (text: string) => {
      buffer += text
      if (process.platform === "win32") buffer = buffer.replaceAll("\r\n", "\n")
      for (;;) {
        const s = buffer.indexOf(start)
        if (s === -1) return
        const e = buffer.indexOf(end, s + start.length)
        if (e === -1) return
        const body = buffer.slice(s + start.length, e)
        buffer = buffer.slice(e + end.length)
        if (!input.accept || input.accept(body)) return finish(body)
      }
    }
    const onData = (d: Buffer) => scan(d.toString())
    const onExit = () => finish(undefined)
    const timer = setTimeout(() => finish(undefined), input.timeoutMs)
    proc.stdout?.on("data", onData)
    proc.once("exit", onExit)
    if (input.initial) scan(input.initial)
  })
}

/**
 * One inspect exchange with a stdin REPL worker: write a single request line
 * carrying a fresh id, then wait for the frame that echoes that id.
 *
 * The caller holds the kernel queue slot. On timeout the slot is released while
 * the worker may still be answering: a late frame is ignored by later runs
 * (they only parse their RESULT markers) and by later inspects (wrong id).
 */
export function inspectFrame(input: {
  proc: ChildProcess
  request: string
  start: string
  end: string
  timeoutMs: number
}): Promise<string | undefined> {
  const id = crypto.randomUUID()
  const frame = readFrame({ ...input, accept: (body) => body.includes(id) })
  input.proc.stdin?.write(`${input.request} ${id}\n`)
  return frame
}
